"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertCircle, ChevronLeft, Loader2, MailCheck } from "lucide-react";
import { Button } from "@/components/portal/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AuthShell } from "@/components/portal/auth-shell";
import { OtpInput } from "@/components/portal/otp-input";
import { PasswordField, PasswordRules } from "@/components/portal/password-field";
import { Notice } from "@/components/portal/ui";
import {
  ApiError,
  PORTAL_USER_TYPES,
  apiRequest,
  errorMessage,
  getToken,
  isStrongPassword,
  setToken,
} from "@/lib/portal/api";

type Step = "email" | "password" | "otp" | "new-password";
// activate: first sign-in (no password yet); reset: forgot password
type OtpPurpose = "activate" | "reset";

const RESEND_SECONDS = 60;
const NOT_FOR_PORTAL =
  "This portal is for company owners and admins. Staff and customers should sign in from the Xsite app.";

export default function PortalLoginPage() {
  const router = useRouter();
  const [step, setStep] = useState<Step>("email");
  const [purpose, setPurpose] = useState<OtpPurpose>("activate");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [otp, setOtp] = useState("");
  const [resetToken, setResetToken] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [resendIn, setResendIn] = useState(0);

  // Already signed in: the portal layout re-checks the token
  useEffect(() => {
    if (getToken()) router.replace("/portal");
  }, [router]);

  useEffect(() => {
    if (resendIn <= 0) return;
    const t = setTimeout(() => setResendIn((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [resendIn]);

  const go = (next: Step) => {
    setError(null);
    setNotice(null);
    setStep(next);
  };

  const run = async (fn: () => Promise<void>) => {
    setLoading(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  const finish = (token: string, userType: string | undefined) => {
    if (!userType || !PORTAL_USER_TYPES.includes(userType)) {
      setError(NOT_FOR_PORTAL);
      return;
    }
    setToken(token);
    router.replace("/portal");
  };

  const sendCode = async (nextPurpose: OtpPurpose) => {
    await apiRequest("/api/auth/otp/send", { method: "POST", body: { email }, auth: false });
    setPurpose(nextPurpose);
    setOtp("");
    setResendIn(RESEND_SECONDS);
    go("otp");
    setNotice("Code sent. If it isn't in your inbox, check your spam folder.");
  };

  const submitEmail = (e: React.FormEvent) => {
    e.preventDefault();
    const normalized = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
      setError("Enter a valid email address.");
      return;
    }
    setEmail(normalized);
    run(async () => {
      let found: { isUser: { userType: string }; hasPassword: boolean };
      try {
        found = await apiRequest("/api/findUser", { method: "POST", body: { email: normalized }, auth: false });
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          throw new Error("No account found for this email. Ask your Xsite administrator to set up your company.");
        }
        throw err;
      }
      if (!PORTAL_USER_TYPES.includes(found.isUser.userType)) throw new Error(NOT_FOR_PORTAL);
      if (found.hasPassword) {
        setPassword("");
        go("password");
      } else {
        // First sign-in: verify the email before choosing a password
        await apiRequest("/api/auth/otp/send", { method: "POST", body: { email: normalized }, auth: false });
        setPurpose("activate");
        setOtp("");
        setResendIn(RESEND_SECONDS);
        go("otp");
        setNotice("Welcome to Xsite. First, confirm this email address is yours.");
      }
    });
  };

  const submitPassword = (e: React.FormEvent) => {
    e.preventDefault();
    if (!password) {
      setError("Enter your password.");
      return;
    }
    run(async () => {
      const res = await apiRequest<{ data: { token: string; user: { userType?: string } } }>("/api/login", {
        method: "POST",
        body: { email, password },
        auth: false,
      });
      finish(res.data.token, res.data.user?.userType);
    });
  };

  const submitOtp = (e: React.FormEvent) => {
    e.preventDefault();
    if (!/^\d{6}$/.test(otp)) {
      setError("Enter the 6-digit code from your email.");
      return;
    }
    run(async () => {
      const res = await apiRequest<{ data: { resetToken: string } }>("/api/auth/otp/verify", {
        method: "POST",
        body: { email, otp },
        auth: false,
      });
      setResetToken(res.data.resetToken);
      setPassword("");
      setConfirm("");
      go("new-password");
    });
  };

  const submitNewPassword = (e: React.FormEvent) => {
    e.preventDefault();
    if (!isStrongPassword(password)) {
      setError("Your password doesn't meet all the requirements below.");
      return;
    }
    if (password !== confirm) {
      setError("Passwords don't match.");
      return;
    }
    run(async () => {
      const res = await apiRequest<{ token: string; user?: { userType?: string } }>("/api/password", {
        method: "POST",
        body: { resetToken, password },
        auth: false,
      });
      finish(res.token, res.user?.userType);
    });
  };

  // First sign-in is a three-step flow; show where the owner is in it
  const activationStep = purpose === "activate" ? (step === "otp" ? 2 : step === "new-password" ? 3 : null) : null;

  const submitButton = (label: string) => (
    <Button type="submit" size="lg" className="w-full" disabled={loading}>
      {loading && <Loader2 className="mr-phi-2xs h-4 w-4 animate-spin" />}
      {label}
    </Button>
  );

  const titles: Record<Step, { title: string; text: React.ReactNode }> = {
    email: { title: "Sign in", text: "Use the email address your company is registered with." },
    password: {
      title: "Enter your password",
      text: (
        <>
          Signing in as <span className="font-medium text-foreground">{email}</span>
        </>
      ),
    },
    otp: { title: "Check your email", text: <>Enter the 6-digit code we sent to <span className="font-medium text-foreground">{email}</span>. It expires in 10 minutes.</> },
    "new-password": {
      title: purpose === "activate" ? "Create a password" : "Choose a new password",
      text: "You'll use it to sign in from now on.",
    },
  };

  return (
    <AuthShell>
      {step !== "email" && (
        <button
          type="button"
          onClick={() => go("email")}
          className="-ml-phi-3xs mb-phi-xl inline-flex items-center gap-phi-3xs text-phi-callout font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <ChevronLeft className="h-4 w-4" /> Use a different email
        </button>
      )}

      <header className="mb-phi-lg">
        {activationStep && (
          <p className="mb-phi-2xs text-phi-label font-medium uppercase tracking-[0.08em] text-primary">Account setup · Step {activationStep} of 3</p>
        )}
        <h2 className="text-phi-title2 font-semibold">{titles[step].title}</h2>
        <p className="mt-phi-2xs text-phi-body text-muted-foreground">{titles[step].text}</p>
      </header>

      {error && (
        <Notice tone="danger" icon={AlertCircle} className="mb-phi-md">
          {error}
        </Notice>
      )}
      {notice && !error && (
        <Notice tone="info" icon={MailCheck} className="mb-phi-md">
          {notice}
        </Notice>
      )}

      {step === "email" && (
        <form onSubmit={submitEmail} className="space-y-phi-md" noValidate>
          <div className="space-y-phi-2xs">
            <Label htmlFor="email" className="text-phi-callout">Email</Label>
            <Input
              id="email"
              type="email"
              autoComplete="email"
              autoFocus
              placeholder="name@company.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="h-10"
              disabled={loading}
            />
          </div>
          {submitButton("Continue")}
          <p className="pt-phi-2xs text-center text-phi-callout text-muted-foreground">
            First time here? Enter your email and we&apos;ll help you set up access.
          </p>
        </form>
      )}

      {step === "password" && (
        <form onSubmit={submitPassword} className="space-y-phi-md" noValidate>
          <div className="space-y-phi-2xs">
            <div className="flex items-center justify-between">
              <Label htmlFor="password" className="text-phi-callout">Password</Label>
              <button
                type="button"
                className="text-phi-callout font-medium text-primary hover:underline disabled:opacity-50"
                disabled={loading}
                onClick={() => run(() => sendCode("reset"))}
              >
                Forgot password?
              </button>
            </div>
            <PasswordField
              id="password"
              autoComplete="current-password"
              autoFocus
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={loading}
            />
          </div>
          {submitButton("Sign in")}
        </form>
      )}

      {step === "otp" && (
        <form onSubmit={submitOtp} className="space-y-phi-md" noValidate>
          <OtpInput value={otp} onChange={setOtp} disabled={loading} autoFocus />
          {submitButton("Verify")}
          <p className="text-center text-phi-callout text-muted-foreground">
            Didn&apos;t receive it?{" "}
            {resendIn > 0 ? (
              <span className="num">Resend in {resendIn}s</span>
            ) : (
              <button
                type="button"
                className="font-medium text-primary hover:underline"
                disabled={loading}
                onClick={() => run(() => sendCode(purpose))}
              >
                Send a new code
              </button>
            )}
          </p>
        </form>
      )}

      {step === "new-password" && (
        <form onSubmit={submitNewPassword} className="space-y-phi-md" noValidate>
          <div className="space-y-phi-2xs">
            <Label htmlFor="new-password" className="text-phi-callout">New password</Label>
            <PasswordField
              id="new-password"
              autoComplete="new-password"
              autoFocus
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={loading}
            />
          </div>
          <PasswordRules password={password} />
          <div className="space-y-phi-2xs">
            <Label htmlFor="confirm-password" className="text-phi-callout">Confirm password</Label>
            <PasswordField
              id="confirm-password"
              autoComplete="new-password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              disabled={loading}
            />
            {confirm && confirm !== password && <p className="text-phi-label text-danger">Passwords don&apos;t match.</p>}
          </div>
          {submitButton(purpose === "activate" ? "Create password and sign in" : "Update password")}
        </form>
      )}
    </AuthShell>
  );
}
