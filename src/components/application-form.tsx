"use client";

import { startTransition, useActionState, useEffect, useRef, useState } from "react";
import { submitApplication } from "@/app/actions/application";
import { cleanAadhaar, formatAadhaar, isValidAadhaar } from "@/lib/aadhaar";
import { NOMINEE_RELATIONS } from "@/lib/i18n";
import { GUARDIAN_RELATIONS } from "@/lib/society";
import { allErrors, applicationSchema, FILE_SLOTS, formText, IFSC_RE, MAX_EXTRA, OPTIONAL_SLOTS, type FileSlot } from "@/lib/validation";
import { ExtraPhotos, ImagePicker } from "./image-picker";
import { useT } from "./lang";
import { PaymentBox, type PaymentInfo } from "./payment-box";
import { clearDraft, loadDraft, saveDraftExtras, saveDraftPhoto, saveDraftText } from "@/lib/form-draft";
import { reportClientError } from "@/lib/report-error";

export type ApplicationDefaults = {
  isEdit: boolean;
  values: Record<string, string>;
  files: Partial<Record<FileSlot | "payment", string>> & { extra: string[] };
};

const PAYMENT_REF_RE = /^[A-Za-z0-9 /-]{0,40}$/;
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

// Number fields: drop anything that isn't allowed as it is typed or pasted
// (phone keyboards can still switch to letters, and desktop keyboards always can).
// The length cap is applied after cleaning (not with maxLength), so pasting "+91 98470 12345" keeps every digit.
function keep(re: RegExp, max: number) {
  return (e: React.FormEvent<HTMLInputElement>) => {
    const el = e.currentTarget;
    const v = el.value.replace(re, "").slice(0, max);
    if (v !== el.value) el.value = v;
  };
}
const ageOnly = keep(/\D/g, 3);
const sharesOnly = keep(/\D/g, 4);
const phoneOnly = keep(/[^\d+]|(?!^)\+/g, 13); // digits, and "+" only at the start (+91…)
const accountOnly = keep(/\D/g, 18);
function ifscOnly(e: React.FormEvent<HTMLInputElement>) {
  const el = e.currentTarget;
  const v = el.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 11);
  if (v !== el.value) el.value = v;
}

type IfscInfo = { code: string; found: boolean; bank?: string; branch?: string };

/** Public IFSC directory (Razorpay). Only the IFSC code is sent. Returns null when the lookup can't be done. */
async function fetchIfsc(code: string): Promise<IfscInfo | null> {
  try {
    const res = await fetch(`https://ifsc.razorpay.com/${encodeURIComponent(code)}`);
    if (res.status === 404) return { code, found: false };
    if (!res.ok) return null;
    const j = (await res.json()) as { BANK?: string; BRANCH?: string };
    return { code, found: true, bank: j.BANK ?? "", branch: j.BRANCH ?? "" };
  } catch {
    return null; // offline / blocked: the format check still applies
  }
}

function Section({ n, title, sub, children }: { n: number; title: string; sub?: string; children: React.ReactNode }) {
  return (
    <section className="card p-4 sm:p-6">
      <div className="mb-4 flex items-center gap-3 border-b border-sand pb-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-brand-soft font-display text-lg font-bold text-brand-dark">{n}</span>
        <div className="min-w-0">
          <h2 className="text-lg font-bold sm:text-xl">{title}</h2>
          {sub && <p className="text-xs text-muted sm:text-sm">{sub}</p>}
        </div>
      </div>
      {children}
    </section>
  );
}

function Field({
  name,
  label,
  error,
  className = "",
  children,
}: {
  name: string;
  label: string;
  error?: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={className} data-error={error ? "true" : undefined}>
      <label htmlFor={name} className="label">
        {label}
      </label>
      {children}
      {error && <p className="field-error">{error}</p>}
    </div>
  );
}

function AadhaarInput({ name, defaultValue, invalid }: { name: string; defaultValue?: string; invalid?: boolean }) {
  const { t } = useT();
  const [v, setV] = useState(formatAadhaar(defaultValue ?? ""));
  const digits = cleanAadhaar(v);
  const status = digits.length < 12 ? null : isValidAadhaar(digits);
  return (
    <>
      <div className="relative">
        <input
          id={name}
          name={name}
          value={v}
          onChange={(e) => setV(formatAadhaar(e.target.value.replace(/\D/g, "")))}
          inputMode="numeric"
          autoComplete="off"
          placeholder="XXXX XXXX XXXX"
          maxLength={14}
          className="input pr-11 font-semibold tracking-[0.12em]"
          aria-invalid={invalid || status === false}
        />
        {status !== null && (
          <span
            className={`absolute inset-y-0 right-3 my-auto flex h-6 w-6 items-center justify-center rounded-full text-sm font-bold text-white ${status ? "bg-leaf" : "bg-danger"}`}
            aria-hidden="true"
          >
            {status ? "✓" : "!"}
          </span>
        )}
      </div>
      {!invalid && status === false && <p className="field-error">{t("aadhaar.liveInvalid")}</p>}
    </>
  );
}

type FormProps = {
  defaults: ApplicationDefaults;
  /** Fee + how to pay; null when the society has no fee set. */
  payment: PaymentInfo | null;
  paymentNote?: string;
  /** Per-user key for the in-tab draft (see lib/form-draft). */
  draftKey: string;
};

type Restored = { values: Record<string, string>; sameAddress: boolean; files: Partial<Record<FileSlot | "payment", File>>; extras: File[] };

const DRAFT_SLOTS = [...FILE_SLOTS, "payment"] as const;

/**
 * Loads a draft saved in this tab (a phone may have closed and reloaded the page, e.g. after
 * opening the camera) and shows the form with it filled in. The form remounts once with the
 * draft, because most fields take their starting value only on first render.
 */
export function ApplicationForm(props: FormProps) {
  const [restored, setRestored] = useState<Restored | null>(null);

  // Notice when the phone killed this page last time (no "pagehide" was seen), and report it
  // with the last field or photo box touched — the likely trigger.
  useEffect(() => {
    const KEY = "coopsoc:apply-open";
    try {
      const prev = sessionStorage.getItem(KEY);
      if (prev) {
        const p = JSON.parse(prev) as { at: number; last?: string };
        reportClientError("page-killed", "Application form page was closed without a normal unload", {
          last: p.last ?? "",
          secondsAgo: Math.round((Date.now() - p.at) / 1000),
        });
      }
    } catch {
      /* ignore */
    }
    const mark = (last?: string) => {
      try {
        sessionStorage.setItem(KEY, JSON.stringify({ at: Date.now(), last }));
      } catch {
        /* ignore */
      }
    };
    mark();
    const onTouch = (e: Event) => {
      const el = e.target as HTMLElement | null;
      const field = el?.closest("input, select, textarea, label") as HTMLInputElement | HTMLLabelElement | null;
      if (!field) return;
      const id = field instanceof HTMLLabelElement ? `label:${field.htmlFor}` : field.type === "file" ? `file:${field.id}` : field.name || field.id;
      if (id) mark(id);
    };
    const onHide = () => {
      try {
        sessionStorage.removeItem(KEY);
      } catch {
        /* ignore */
      }
    };
    document.addEventListener("focusin", onTouch);
    document.addEventListener("click", onTouch, true);
    window.addEventListener("pagehide", onHide);
    return () => {
      document.removeEventListener("focusin", onTouch);
      document.removeEventListener("click", onTouch, true);
      window.removeEventListener("pagehide", onHide);
      onHide();
    };
  }, []);

  useEffect(() => {
    let alive = true;
    loadDraft(props.draftKey, DRAFT_SLOTS).then((d) => {
      if (!alive || (!d.text && !Object.keys(d.files).length && !d.extras.length)) return;
      setRestored({ values: d.text?.values ?? {}, sameAddress: !!d.text?.sameAddress, files: d.files, extras: d.extras });
    });
    return () => {
      alive = false;
    };
  }, [props.draftKey]);

  if (!restored) return <ApplicationFormInner key="initial" {...props} />;
  // Saved draft wins over the stored application: it holds the newer, unsent edits.
  const values = { ...props.defaults.values };
  for (const [key, val] of Object.entries(restored.values)) if (val) values[key] = val;
  return (
    <ApplicationFormInner
      key="restored"
      {...props}
      defaults={{ ...props.defaults, values }}
      restored={restored}
      onDiscard={() => {
        clearDraft(props.draftKey, DRAFT_SLOTS);
        window.location.reload();
      }}
    />
  );
}

function ApplicationFormInner({
  defaults,
  payment,
  paymentNote,
  draftKey,
  restored,
  onDiscard,
}: FormProps & { restored?: Restored; onDiscard?: () => void }) {
  const { t, lang } = useT();
  const [state, action, pending] = useActionState(submitApplication, undefined);
  const [clientErrors, setClientErrors] = useState<Record<string, string>>({});
  const [files, setFiles] = useState<Partial<Record<FileSlot | "payment", File>>>(restored?.files ?? {});
  const [keepExtra, setKeepExtra] = useState<number[]>(defaults.files.extra.map((_, i) => i));
  const [addedExtra, setAddedExtra] = useState<File[]>(restored?.extras ?? []);
  const [address, setAddress] = useState(defaults.values.address ?? "");
  const [nomineeAddress, setNomineeAddress] = useState(defaults.values.nomineeAddress ?? "");
  const [sameAddress, setSameAddress] = useState(restored?.sameAddress ?? false);
  const [showRestored, setShowRestored] = useState(!!restored);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [bankName, setBankName] = useState(defaults.values.bankName ?? "");
  const [bankBranch, setBankBranch] = useState(defaults.values.bankBranch ?? "");
  const [ifscInfo, setIfscInfo] = useState<IfscInfo | null>(null);

  // Check the IFSC against the public directory and fill bank + branch if they are still empty.
  async function lookupIfsc(raw: string) {
    const code = raw.trim().toUpperCase();
    if (!IFSC_RE.test(code)) return setIfscInfo(null);
    if (ifscInfo?.code === code) return;
    const info = await fetchIfsc(code);
    setIfscInfo(info);
    if (info?.found) {
      if (!bankName.trim() && info.bank) {
        setBankName(info.bank);
        clear("bankName");
      }
      if (!bankBranch.trim() && info.branch) {
        setBankBranch(info.branch);
        clear("bankBranch");
      }
    }
  }
  const [scrollTick, setScrollTick] = useState(0);
  const [uploadTooBig, setUploadTooBig] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  const rawErrors = { ...(state?.errors ?? {}), ...clientErrors };
  const v = defaults.values;

  // Bring the first problem into view after a failed submit.
  useEffect(() => {
    if (!scrollTick && !state) return;
    const el = formRef.current?.querySelector('[data-error="true"]') ?? document.getElementById("form-alert");
    el?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [state, scrollTick]);

  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    if (sameAddress) fd.set("nomineeAddress", address);

    const raw = formText(fd);
    const parsed = applicationSchema.safeParse(raw);
    const ce = allErrors(raw, parsed.success ? undefined : parsed.error);
    for (const slot of FILE_SLOTS) if (!files[slot] && !defaults.files[slot] && !OPTIONAL_SLOTS.has(slot)) ce[slot] = "v.photoRequired";
    if (payment && !files.payment && !defaults.files.payment) ce.payment = "v.paymentRequired";
    if (!PAYMENT_REF_RE.test(String(fd.get("paymentRef") ?? "").trim())) ce.paymentRef = "v.paymentRef";

    setClientErrors(ce);
    if (Object.keys(ce).length) {
      setScrollTick((n) => n + 1);
      return;
    }

    // The host accepts at most ~4.5 MB per request; photos are compressed, but a photo
    // the browser couldn't shrink (some HEIC files) can still be several MB.
    const uploadBytes = Object.values(files).reduce((s, f) => s + (f?.size ?? 0), 0) + addedExtra.reduce((s, f) => s + f.size, 0);
    if (uploadBytes > MAX_UPLOAD_BYTES) {
      setUploadTooBig(true);
      setScrollTick((n) => n + 1);
      return;
    }
    setUploadTooBig(false);

    for (const slot of FILE_SLOTS) if (files[slot]) fd.set(slot, files[slot]!);
    if (files.payment) fd.set("payment", files.payment);
    for (const f of addedExtra) fd.append("extra", f);
    for (const i of keepExtra) fd.append("keepExtra", String(i));
    startTransition(() => action(fd));
  }

  const clear = (k: string) => {
    if (!clientErrors[k]) return;
    setClientErrors((prev) => Object.fromEntries(Object.entries(prev).filter(([key]) => key !== k)));
  };
  const setFile = (slot: FileSlot | "payment") => (f: File) => {
    setFiles((p) => ({ ...p, [slot]: f }));
    clear(slot);
    void saveDraftPhoto(draftKey, slot, f);
  };

  // Autosave the typed fields (debounced) so a phone reload doesn't wipe the form.
  function scheduleSave() {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      const form = formRef.current;
      if (!form) return;
      const fd = new FormData(form);
      const values = formText(fd);
      values.paymentRef = String(fd.get("paymentRef") ?? "");
      saveDraftText(draftKey, values, sameAddressRef.current);
    }, 400);
  }
  // The save runs after a short delay, so it reads the tick from a ref that always has the latest value.
  // (Ticking the box bubbles to the form's onChange, which schedules the save; an untouched form saves nothing.)
  const sameAddressRef = useRef(sameAddress);
  useEffect(() => {
    sameAddressRef.current = sameAddress;
  }, [sameAddress]);
  useEffect(() => {
    void saveDraftExtras(draftKey, addedExtra);
  }, [draftKey, addedExtra]);

  const err = (k: string) => (rawErrors[k] ? t(rawErrors[k], { max: MAX_EXTRA }) : undefined);
  const inv = (k: string) => (rawErrors[k] ? true : undefined);
  const hasErrors = Object.keys(rawErrors).length > 0;
  // The fee comes first, so the other sections shift by one when it is shown.
  const n = (i: number) => (payment ? i + 1 : i);

  return (
    <form
      ref={formRef}
      onSubmit={onSubmit}
      noValidate
      className="space-y-5"
      onChange={(e) => {
        clear((e.target as unknown as HTMLInputElement).name);
        scheduleSave();
      }}
    >
      {showRestored && (
        <div className="alert alert-ok flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between" role="status">
          <span>{t("draft.restored")}</span>
          <span className="flex shrink-0 gap-2">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowRestored(false)}>
              {t("draft.ok")}
            </button>
            <button type="button" className="btn btn-ghost btn-sm text-danger" onClick={onDiscard}>
              {t("draft.discard")}
            </button>
          </span>
        </div>
      )}

      {(state?.error || hasErrors || uploadTooBig) && (
        <p id="form-alert" className="alert alert-error" role="alert">
          {uploadTooBig && !hasErrors ? t("v.uploadTooBig") : t(state?.error ?? "form.fixSummary")}
        </p>
      )}

      {payment && (
        <Section n={1} title={t("sec.payment")} sub={t("sec.paymentSub")}>
          {paymentNote && <p className="alert alert-warn mb-4">{paymentNote}</p>}
          <PaymentBox info={payment} />
          <div className="mt-5 grid gap-4 sm:grid-cols-[14rem_1fr] sm:items-start">
            <ImagePicker
              id="payment"
              label={t("pay.screenshot")}
              shape="portrait"
              hint={t("pay.screenshotHint")}
              file={files.payment ?? null}
              existingUrl={defaults.files.payment}
              onChange={setFile("payment")}
              error={err("payment")}
            />
            <Field name="paymentRef" label={t("pay.ref")} error={err("paymentRef")}>
              <input
                id="paymentRef"
                name="paymentRef"
                defaultValue={v.paymentRef}
                autoComplete="off"
                autoCapitalize="characters"
                className="input font-semibold tracking-wide"
                placeholder="412345678901"
                maxLength={40}
                aria-invalid={inv("paymentRef")}
              />
            </Field>
          </div>
        </Section>
      )}

      <Section n={n(1)} title={t("sec.applicant")}>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field name="name" label={t("f.name")} error={err("name")} className="sm:col-span-2">
            <input id="name" name="name" defaultValue={v.name} autoComplete="name" className="input" aria-invalid={inv("name")} />
          </Field>

          <Field name="guardianName" label={t("f.guardian")} error={err("guardianRelation") ?? err("guardianName")} className="sm:col-span-2">
            <div className="flex gap-2">
              <select
                name="guardianRelation"
                defaultValue={v.guardianRelation || ""}
                className="input w-[8.5rem] shrink-0"
                aria-label={t("f.relation")}
                aria-invalid={inv("guardianRelation")}
              >
                <option value="" disabled>
                  {t("f.relation")}
                </option>
                {GUARDIAN_RELATIONS.map((r) => (
                  <option key={r} value={r}>
                    {t(`rel.${r}`)}
                  </option>
                ))}
              </select>
              <input id="guardianName" name="guardianName" defaultValue={v.guardianName} className="input min-w-0" aria-invalid={inv("guardianName")} />
            </div>
          </Field>

          <Field name="age" label={t("f.age")} error={err("age")}>
            <input id="age" name="age" defaultValue={v.age} inputMode="numeric" pattern="[0-9]*" onInput={ageOnly} className="input" aria-invalid={inv("age")} />
          </Field>
          <Field name="occupation" label={t("f.occupation")} error={err("occupation")}>
            <input id="occupation" name="occupation" defaultValue={v.occupation} className="input" placeholder={t("f.occupationPh")} aria-invalid={inv("occupation")} />
          </Field>
          <Field name="phone" label={t("f.phone")} error={err("phone")}>
            <input id="phone" name="phone" type="tel" defaultValue={v.phone} inputMode="tel" autoComplete="tel" onInput={phoneOnly} className="input" placeholder="98XXXXXXXX" aria-invalid={inv("phone")} />
          </Field>
          <Field name="aadhaar" label={t("f.aadhaar")} error={err("aadhaar")}>
            <AadhaarInput name="aadhaar" defaultValue={v.aadhaar} invalid={inv("aadhaar")} />
          </Field>
        </div>
      </Section>

      <Section n={n(2)} title={t("sec.address")}>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field name="address" label={t("f.address")} error={err("address")} className="sm:col-span-3">
            <textarea id="address" name="address" value={address} onChange={(e) => setAddress(e.target.value)} rows={3} className="input" placeholder={t("f.addressPh")} aria-invalid={inv("address")} />
          </Field>
          <Field name="desam" label={t("f.desam")} error={err("desam")}>
            <input id="desam" name="desam" defaultValue={v.desam} className="input" aria-invalid={inv("desam")} />
          </Field>
          <Field name="village" label={t("f.village")} error={err("village")}>
            <input id="village" name="village" defaultValue={v.village} className="input" aria-invalid={inv("village")} />
          </Field>
          <Field name="taluk" label={t("f.taluk")} error={err("taluk")}>
            <input id="taluk" name="taluk" defaultValue={v.taluk} className="input" aria-invalid={inv("taluk")} />
          </Field>
        </div>
      </Section>

      <Section n={n(3)} title={t("sec.bank")} sub={t("sec.bankSub")}>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field name="bankHolder" label={t("f.bankHolder")} error={err("bankHolder")} className="sm:col-span-2">
            <input id="bankHolder" name="bankHolder" defaultValue={v.bankHolder} autoComplete="off" className="input" aria-invalid={inv("bankHolder")} />
          </Field>
          <Field name="bankAccount" label={t("f.bankAccount")} error={err("bankAccount")}>
            <input
              id="bankAccount"
              name="bankAccount"
              defaultValue={v.bankAccount}
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="off"
              onInput={accountOnly}
              className="input font-semibold tracking-wider"
              aria-invalid={inv("bankAccount")}
            />
          </Field>
          <Field name="bankAccount2" label={t("f.bankAccount2")} error={err("bankAccount2")}>
            <input
              id="bankAccount2"
              name="bankAccount2"
              defaultValue={v.bankAccount}
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="off"
              onInput={accountOnly}
              onPaste={(e) => e.preventDefault()}
              className="input font-semibold tracking-wider"
              aria-invalid={inv("bankAccount2")}
            />
            {!err("bankAccount2") && <p className="hint">{t("f.bankAccount2Hint")}</p>}
          </Field>
          <Field name="bankIfsc" label={t("f.ifsc")} error={err("bankIfsc")}>
            <input
              id="bankIfsc"
              name="bankIfsc"
              defaultValue={v.bankIfsc}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              placeholder="SBIN0001234"
              onInput={ifscOnly}
              onBlur={(e) => lookupIfsc(e.currentTarget.value)}
              className="input font-semibold uppercase tracking-wider"
              aria-invalid={inv("bankIfsc")}
            />
            {!err("bankIfsc") &&
              (ifscInfo?.found ? (
                <p className="mt-1 text-sm font-semibold text-leaf">{t("f.ifscFound", { bank: ifscInfo.bank ?? "", branch: ifscInfo.branch ?? "" })}</p>
              ) : ifscInfo?.found === false ? (
                <p className="mt-1 text-sm text-[#7a5310]">{t("v.ifscUnknown")}</p>
              ) : (
                <p className="hint">{t("f.ifscHint")}</p>
              ))}
          </Field>
          <Field name="bankName" label={t("f.bankName")} error={err("bankName")}>
            <input id="bankName" name="bankName" value={bankName} onChange={(e) => setBankName(e.target.value)} className="input" aria-invalid={inv("bankName")} />
          </Field>
          <Field name="bankBranch" label={t("f.bankBranch")} error={err("bankBranch")} className="sm:col-span-2">
            <input id="bankBranch" name="bankBranch" value={bankBranch} onChange={(e) => setBankBranch(e.target.value)} className="input" aria-invalid={inv("bankBranch")} />
          </Field>
        </div>
      </Section>

      <Section n={n(4)} title={t("sec.nominee")} sub={t("sec.nomineeSub")}>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field name="nomineeName" label={t("f.nomineeName")} error={err("nomineeName")}>
            <input id="nomineeName" name="nomineeName" defaultValue={v.nomineeName} className="input" aria-invalid={inv("nomineeName")} />
          </Field>
          <Field name="nomineeRelation" label={t("f.nomineeRelation")} error={err("nomineeRelation")}>
            <input id="nomineeRelation" name="nomineeRelation" list="relations" defaultValue={v.nomineeRelation} className="input" aria-invalid={inv("nomineeRelation")} />
            <datalist id="relations">
              {NOMINEE_RELATIONS[lang].map((r) => (
                <option key={r} value={r} />
              ))}
            </datalist>
          </Field>
          <Field name="nomineeAge" label={t("f.age")} error={err("nomineeAge")}>
            <input id="nomineeAge" name="nomineeAge" defaultValue={v.nomineeAge} inputMode="numeric" pattern="[0-9]*" onInput={ageOnly} className="input" aria-invalid={inv("nomineeAge")} />
          </Field>
          <Field name="nomineePhone" label={t("f.phone")} error={err("nomineePhone")}>
            <input id="nomineePhone" name="nomineePhone" type="tel" defaultValue={v.nomineePhone} inputMode="tel" onInput={phoneOnly} className="input" placeholder="98XXXXXXXX" aria-invalid={inv("nomineePhone")} />
          </Field>
          <Field name="nomineeAadhaar" label={t("f.aadhaar")} error={err("nomineeAadhaar")} className="sm:col-span-2 sm:max-w-[calc(50%-0.5rem)]">
            <AadhaarInput name="nomineeAadhaar" defaultValue={v.nomineeAadhaar} invalid={inv("nomineeAadhaar")} />
          </Field>
          <Field name="nomineeAddress" label={t("f.nomineeAddress")} error={err("nomineeAddress")} className="sm:col-span-2">
            <label className="mb-2 flex cursor-pointer items-center gap-2 text-sm text-muted">
              <input type="checkbox" checked={sameAddress} onChange={(e) => setSameAddress(e.target.checked)} className="h-5 w-5 accent-[var(--color-brand)]" />
              {t("f.sameAddress")}
            </label>
            <textarea
              id="nomineeAddress"
              name="nomineeAddress"
              rows={3}
              value={sameAddress ? address : nomineeAddress}
              onChange={(e) => setNomineeAddress(e.target.value)}
              readOnly={sameAddress}
              className={`input ${sameAddress ? "bg-cream text-muted" : ""}`}
              aria-invalid={inv("nomineeAddress")}
            />
          </Field>
        </div>

        <div className="mt-6 border-t border-sand pt-4">
          <p className="mb-3 font-bold">{t("f.nomineeDocs")}</p>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-5">
            <ImagePicker id="nomineePhoto" label={t("f.photo")} hint={t("f.optional")} shape="portrait" file={files.nomineePhoto ?? null} existingUrl={defaults.files.nomineePhoto} onChange={setFile("nomineePhoto")} error={err("nomineePhoto")} />
            <ImagePicker id="nomineeAadhaarFront" label={t("f.aadhaarFront")} file={files.nomineeAadhaarFront ?? null} existingUrl={defaults.files.nomineeAadhaarFront} onChange={setFile("nomineeAadhaarFront")} error={err("nomineeAadhaarFront")} />
            <ImagePicker id="nomineeAadhaarBack" label={t("f.aadhaarBack")} file={files.nomineeAadhaarBack ?? null} existingUrl={defaults.files.nomineeAadhaarBack} onChange={setFile("nomineeAadhaarBack")} error={err("nomineeAadhaarBack")} />
          </div>
        </div>
      </Section>

      <Section n={n(5)} title={t("sec.shares")}>
        <Field name="shares" label={t("f.shares")} error={err("shares")} className="max-w-xs">
          <input id="shares" name="shares" defaultValue={v.shares || "1"} inputMode="numeric" pattern="[0-9]*" onInput={sharesOnly} className="input" aria-invalid={inv("shares")} />
        </Field>
      </Section>

      <Section n={n(6)} title={t("sec.docs")}>
        <div className="grid grid-cols-2 gap-3 sm:gap-5 lg:grid-cols-4">
          <ImagePicker id="photo" label={t("f.photo")} hint={t("f.optional")} shape="portrait" file={files.photo ?? null} existingUrl={defaults.files.photo} onChange={setFile("photo")} error={err("photo")} />
          <ImagePicker id="signature" label={t("f.signature")} shape="portrait" hint={t("f.signatureHint")} file={files.signature ?? null} existingUrl={defaults.files.signature} onChange={setFile("signature")} error={err("signature")} />
          <ImagePicker id="aadhaarFront" label={t("f.aadhaarFront")} file={files.aadhaarFront ?? null} existingUrl={defaults.files.aadhaarFront} onChange={setFile("aadhaarFront")} error={err("aadhaarFront")} />
          <ImagePicker id="aadhaarBack" label={t("f.aadhaarBack")} file={files.aadhaarBack ?? null} existingUrl={defaults.files.aadhaarBack} onChange={setFile("aadhaarBack")} error={err("aadhaarBack")} />
        </div>
        <div className="mt-6">
          <ExtraPhotos existing={defaults.files.extra} keep={keepExtra} setKeep={setKeepExtra} added={addedExtra} setAdded={setAddedExtra} max={MAX_EXTRA} error={err("extra")} />
        </div>
      </Section>

      <section className="card bg-gradient-to-br from-paper to-brand-soft/40 p-4 sm:p-6" data-error={err("declaration") ? "true" : undefined}>
        <p className="font-display text-lg font-semibold">{t("decl.sir")}</p>
        <p className="mt-1 leading-relaxed text-ink/90">{t("decl.text")}</p>
        <label className="mt-4 flex cursor-pointer items-start gap-3 rounded-xl bg-paper p-3 ring-1 ring-sand">
          <input type="checkbox" name="declaration" defaultChecked={defaults.isEdit || defaults.values.declaration === "on"} className="mt-0.5 h-6 w-6 shrink-0 accent-[var(--color-brand)]" />
          <span className="text-sm">{t("decl.agree")}</span>
        </label>
        {err("declaration") && <p className="field-error">{err("declaration")}</p>}
      </section>

      <div className="sticky bottom-0 z-20 -mx-4 border-t border-sand bg-cream/95 px-4 py-3 backdrop-blur sm:static sm:mx-0 sm:border-0 sm:bg-transparent sm:p-0">
        <button className="btn btn-primary w-full text-lg sm:w-auto sm:min-w-64" disabled={pending}>
          {pending ? t("submit.pending") : defaults.isEdit ? t("submit.edit") : t("submit.new")}
        </button>
      </div>
    </form>
  );
}
