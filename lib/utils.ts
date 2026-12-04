import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// tailwind-merge has to know the custom tokens from tailwind.config.ts, or it
// keeps conflicting classes (p-phi-md + p-0) and mistakes text-phi-* sizes for
// text colours and drops them.
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      spacing: ["phi-3xs", "phi-2xs", "phi-xs", "phi-md", "phi-lg", "phi-xl", "phi-2xl"],
      borderRadius: ["phi-card", "phi-field", "phi-frame"],
    },
    classGroups: {
      "font-size": [
        {
          text: [
            "phi-caption",
            "phi-label",
            "phi-subheading",
            "phi-callout",
            "phi-body",
            "phi-heading",
            "phi-title3",
            "phi-title2",
            "phi-title1",
          ],
        },
      ],
      shadow: [{ shadow: ["phi-sm", "phi-md", "phi-lg"] }],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
