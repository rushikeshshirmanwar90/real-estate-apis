"use client";

import { forwardRef, useState } from "react";
import { Check, Eye, EyeOff } from "lucide-react";
import { Input } from "@/components/ui/input";
import { PASSWORD_RULES } from "@/lib/portal/api";
import { cn } from "@/lib/utils";

export const PasswordField = forwardRef<HTMLInputElement, React.ComponentProps<typeof Input>>(
  function PasswordField({ className, ...props }, ref) {
    const [visible, setVisible] = useState(false);
    return (
      <div className="relative">
        <Input ref={ref} type={visible ? "text" : "password"} className={cn("pr-10", className)} {...props} />
        <button
          type="button"
          onClick={() => setVisible((v) => !v)}
          className="absolute inset-y-0 right-0 flex w-10 items-center justify-center text-muted-foreground hover:text-foreground"
          aria-label={visible ? "Hide password" : "Show password"}
          tabIndex={-1}
        >
          {visible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
        </button>
      </div>
    );
  }
);

/** Live checklist of the server's password rules. */
export function PasswordRules({ password }: { password: string }) {
  return (
    <ul className="grid gap-x-phi-md gap-y-phi-2xs text-phi-label sm:grid-cols-2">
      {PASSWORD_RULES.map((rule) => {
        const ok = rule.test(password);
        return (
          <li key={rule.label} className={cn("flex items-center gap-phi-2xs", ok ? "text-foreground" : "text-muted-foreground")}>
            {ok ? <Check className="h-3.5 w-3.5 shrink-0 text-success stroke-[2.5]" /> : <span className="mx-[3px] h-2 w-2 shrink-0 rounded-full border border-input" />}
            {rule.label}
          </li>
        );
      })}
    </ul>
  );
}
