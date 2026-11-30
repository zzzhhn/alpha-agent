// frontend/src/app/(auth)/register/page.tsx
"use client";
//
// Open registration form: email + password + confirm. Calls the C1
// registerAction (a "use server" action); on ok:true it signs the new
// user straight in via signIn("credentials", ...) and redirects. tm-*
// token styling + getLocaleFromStorage() locale pattern mirror
// signin/page.tsx. No useSearchParams here, so no Suspense wrapper needed.
import { useState, useEffect } from "react";
import Link from "next/link";
import { signIn } from "next-auth/react";
import { registerAction, type RegisterError } from "./actions";
import { t, getLocaleFromStorage, type Locale } from "@/lib/i18n";
import { TmButton } from "@/components/tm/TmButton";
import { TmInput } from "@/components/tm/TmField";

// Map a RegisterError code to an i18n key (keys defined in C2 Option A).
const ERROR_KEY: Record<RegisterError, Parameters<typeof t>[1]> = {
  invalid: "register.error_invalid",
  rate_limited: "register.error_rate_limited",
  email_taken: "register.error_email_taken",
  server_error: "register.error_server",
};

export default function RegisterPage() {
  const [locale, setLocale] = useState<Locale>("zh");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [registered, setRegistered] = useState(false);
  const [errorKey, setErrorKey] = useState<Parameters<typeof t>[1] | null>(null);

  useEffect(() => {
    setLocale(getLocaleFromStorage());
  }, []);

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || registered) return;
    setSubmitting(true);
    setErrorKey(null);

    const fd = new FormData();
    fd.set("email", email);
    fd.set("password", password);
    fd.set("confirmPassword", confirmPassword);

    try {
      const result = await registerAction(fd);
      if (!result.ok) {
        setErrorKey(ERROR_KEY[result.error]);
        return;
      }
    } catch {
      setErrorKey("register.error_server");
      return;
    } finally {
      setSubmitting(false);
    }

    setRegistered(true);
    setPassword("");
    setConfirmPassword("");
    try {
      const result = await signIn("credentials", { email, password, redirectTo: "/picks", redirect: false });
      if (result?.ok && result.url) window.location.assign(result.url);
      else setErrorKey("signin.error_default");
    } catch {
      setErrorKey("signin.error_default");
    }
  };

  return (
    <div className="mx-auto mt-8 w-[calc(100%-2rem)] max-w-sm sm:mt-24 rounded border border-tm-rule bg-tm-bg-2 p-6">
      <h1 className="mb-4 text-lg font-semibold text-tm-fg">
        {t(locale, "register.title")}
      </h1>
      {registered ? (
        <div className="space-y-2 text-sm">
          <p role="status">{locale === "zh" ? "账户已创建。" : "Account created."}</p>
          {errorKey && <p role="alert" className="text-tm-neg">{t(locale, errorKey)}</p>}
          <Link href="/signin" className="text-tm-accent hover:underline">{t(locale, "register.signin_link")}</Link>
        </div>
      ) : (
        <>
          <form onSubmit={onSubmit} className="space-y-3">
            <TmInput
              label={t(locale, "register.email_label")}
              type="email"
              required
              autoComplete="email"
              disabled={submitting}
              value={email}
              onChange={setEmail}
              placeholder={t(locale, "register.email_placeholder")}
            />
            <TmInput
              label={t(locale, "register.password_label")}
              type="password"
              required
              minLength={8}
              maxLength={32}
              autoComplete="new-password"
              disabled={submitting}
              value={password}
              onChange={setPassword}
              placeholder={t(locale, "register.password_placeholder")}
            />
            <TmInput
              label={t(locale, "register.confirm_label")}
              type="password"
              required
              minLength={8}
              maxLength={32}
              autoComplete="new-password"
              disabled={submitting}
              value={confirmPassword}
              onChange={setConfirmPassword}
              placeholder={t(locale, "register.confirm_placeholder")}
            />
            {errorKey && (
              <p role="alert" className="text-xs text-tm-neg">{t(locale, errorKey)}</p>
            )}
            <TmButton
              type="submit"
              loading={submitting}
              loadingLabel={t(locale, "register.submitting")}
              className="w-full"
            >
              {t(locale, "register.submit_button")}
            </TmButton>
          </form>
          <p className="mt-4 text-center text-xs text-tm-muted">
            {t(locale, "register.have_account")}{" "}
            <Link href="/signin" className="text-tm-accent hover:underline">
              {t(locale, "register.signin_link")}
            </Link>
          </p>
        </>
      )}
    </div>
  );
}
