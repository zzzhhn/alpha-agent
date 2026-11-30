// frontend/src/app/(auth)/signin/page.tsx
"use client";
//
// Phase 4b: password form + "Sign in with Google" + links to /register and
// /forgot-password. Replaces the magic-link email-only form. SignInForm
// uses useSearchParams (callbackUrl), so it stays wrapped in <Suspense>:
// removing the wrapper would fail the next build static-prerender pass.
import { Suspense, useState, useEffect, useRef } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { signIn } from "next-auth/react";
import { t, getLocaleFromStorage, type Locale } from "@/lib/i18n";
import { TmButton } from "@/components/tm/TmButton";
import { TmInput } from "@/components/tm/TmField";

function SignInForm() {
  const [locale, setLocale] = useState<Locale>("zh");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState<"credentials" | "google" | null>(null);
  const [error, setError] = useState<"signin.error_credentials" | "signin.error_default" | null>(null);
  const locked = useRef(false);
  const params = useSearchParams();
  const callbackUrl = params.get("callbackUrl") ?? "/picks";

  useEffect(() => {
    setLocale(getLocaleFromStorage());
  }, []);

  async function submit(provider: "credentials" | "google") {
    if (locked.current) return;
    locked.current = true;
    setPending(provider);
    setError(null);
    let navigating = false;
    try {
      if (provider === "google") {
        await signIn("google", { redirectTo: callbackUrl });
        navigating = true;
      } else {
        const result = await signIn("credentials", { email, password, redirectTo: callbackUrl, redirect: false });
        if (result?.ok && result.url) {
          window.location.assign(result.url);
          navigating = true;
        } else {
          setError(result?.error === "CredentialsSignin" ? "signin.error_credentials" : "signin.error_default");
        }
      }
    } catch {
      setError("signin.error_default");
    } finally {
      if (!navigating) {
        locked.current = false;
        setPending(null);
      }
    }
  }

  return (
    <div className="mx-auto mt-8 w-[calc(100%-2rem)] max-w-sm sm:mt-24 rounded border border-tm-rule bg-tm-bg-2 p-6">
      <h1 className="mb-4 text-lg font-semibold text-tm-fg">
        {t(locale, "signin.title")}
      </h1>
      <form onSubmit={(event) => { event.preventDefault(); void submit("credentials"); }} className="space-y-3">
        <TmInput
          label={t(locale, "signin.email_label")}
          type="email"
          required
          autoComplete="email"
          disabled={pending !== null}
          value={email}
          onChange={setEmail}
          placeholder={t(locale, "signin.email_placeholder")}
        />
        <TmInput
          label={t(locale, "signin.password_label")}
          type="password"
          required
          autoComplete="current-password"
          disabled={pending !== null}
          value={password}
          onChange={setPassword}
          placeholder={t(locale, "signin.password_placeholder")}
        />
        <TmButton
          type="submit"
          disabled={pending !== null}
          loading={pending === "credentials"}
          loadingLabel={t(locale, "signin.signing_in")}
          className="w-full"
        >
          {t(locale, "signin.signin_button")}
        </TmButton>
      </form>
      <TmButton
        type="button"
        onClick={() => void submit("google")}
        disabled={pending !== null}
        loading={pending === "google"}
        loadingLabel={t(locale, "signin.signing_in")}
        variant="secondary"
        className="mt-3 w-full"
      >
        {t(locale, "signin.google_button")}
      </TmButton>
      {error && <p role="alert" className="mt-3 text-sm text-tm-neg">{t(locale, error)}</p>}
      <div className="mt-4 flex flex-col gap-1 text-center text-xs text-tm-muted">
        <Link href="/register" className="text-tm-accent hover:underline">
          {t(locale, "signin.register_link")}
        </Link>
        <Link href="/forgot-password" className="text-tm-accent hover:underline">
          {t(locale, "signin.forgot_link")}
        </Link>
      </div>
    </div>
  );
}

export default function SignInPage() {
  return (
    <Suspense fallback={null}>
      <SignInForm />
    </Suspense>
  );
}
