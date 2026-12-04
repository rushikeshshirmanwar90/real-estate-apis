/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: ["class"],
  content: [
    "./pages/**/*.{ts,tsx}",
    "./components/**/*.{ts,tsx}",
    "./app/**/*.{ts,tsx}",
    "./src/**/*.{ts,tsx}",
    "*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    container: {
      center: true,
      padding: "2rem",
      screens: {
        "2xl": "1400px",
      },
    },
    extend: {
      // Owner-portal design tokens. The variables are defined in app/portal/portal.css
      // (light, dark and increased-contrast values), so these utilities only take
      // effect inside the portal.
      spacing: {
        "phi-3xs": "var(--space-3xs)",
        "phi-2xs": "var(--space-2xs)",
        "phi-xs": "var(--space-xs)",
        "phi-md": "var(--space-md)",
        "phi-lg": "var(--space-lg)",
        "phi-xl": "var(--space-xl)",
        "phi-2xl": "var(--space-2xl)",
      },
      fontSize: {
        "phi-caption": ["var(--fs-caption)", { lineHeight: "1.272", letterSpacing: "-0.004em" }],
        "phi-label": ["var(--fs-label)", { lineHeight: "1.272", letterSpacing: "-0.004em" }],
        "phi-subheading": ["var(--fs-subheading)", { lineHeight: "1.272", letterSpacing: "-0.006em" }],
        "phi-callout": ["var(--fs-callout)", { lineHeight: "1.272", letterSpacing: "-0.009em" }],
        "phi-body": ["var(--fs-body)", { lineHeight: "1.618", letterSpacing: "-0.011em" }],
        "phi-heading": ["var(--fs-heading)", { lineHeight: "1.272", letterSpacing: "-0.014em" }],
        "phi-title3": ["var(--fs-title3)", { lineHeight: "1.272", letterSpacing: "-0.016em" }],
        "phi-title2": ["var(--fs-title2)", { lineHeight: "1.272", letterSpacing: "-0.018em" }],
        "phi-title1": ["var(--fs-title1)", { lineHeight: "1.128", letterSpacing: "-0.022em" }],
      },
      borderRadius: {
        "phi-card": "var(--radius-card)",
        "phi-field": "var(--radius-field)",
        "phi-frame": "var(--radius-frame)",
      },
      boxShadow: {
        "phi-sm": "var(--shadow-sm)",
        "phi-md": "var(--shadow-md)",
        "phi-lg": "var(--shadow-lg)",
      },
      colors: {
        canvas: "hsl(var(--canvas))",
        surface: "hsl(var(--surface))",
        separator: "hsl(var(--separator))",
        fill: {
          DEFAULT: "hsl(var(--fill))",
          strong: "hsl(var(--fill-strong))",
        },
        label: {
          secondary: "hsl(var(--label-secondary))",
          tertiary: "hsl(var(--label-tertiary))",
        },
        brand: {
          50: "hsl(var(--brand-50))",
          100: "hsl(var(--brand-100))",
          500: "hsl(var(--brand-500))",
          ink: "hsl(var(--brand-ink))",
        },
        danger: {
          DEFAULT: "hsl(var(--danger))",
          soft: "hsl(var(--danger-soft))",
          line: "hsl(var(--danger-line))",
        },
        success: {
          DEFAULT: "hsl(var(--success))",
          soft: "hsl(var(--success-soft))",
          line: "hsl(var(--success-line))",
        },
        warning: {
          DEFAULT: "hsl(var(--warning))",
          soft: "hsl(var(--warning-soft))",
          line: "hsl(var(--warning-line))",
        },
        border: "hsl(var(--border))",
        input: "hsl(var(--input))",
        ring: "hsl(var(--ring))",
        background: "hsl(var(--background))",
        foreground: "hsl(var(--foreground))",
        primary: {
          DEFAULT: "hsl(var(--primary))",
          foreground: "hsl(var(--primary-foreground))",
        },
        secondary: {
          DEFAULT: "hsl(var(--secondary))",
          foreground: "hsl(var(--secondary-foreground))",
        },
        destructive: {
          DEFAULT: "hsl(var(--destructive))",
          foreground: "hsl(var(--destructive-foreground))",
        },
        muted: {
          DEFAULT: "hsl(var(--muted))",
          foreground: "hsl(var(--muted-foreground))",
        },
        accent: {
          DEFAULT: "hsl(var(--accent))",
          foreground: "hsl(var(--accent-foreground))",
        },
        popover: {
          DEFAULT: "hsl(var(--popover))",
          foreground: "hsl(var(--popover-foreground))",
        },
        card: {
          DEFAULT: "hsl(var(--card))",
          foreground: "hsl(var(--card-foreground))",
        },
      },
      borderRadius: {
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
      },
      keyframes: {
        "accordion-down": {
          from: { height: 0 },
          to: { height: "var(--radix-accordion-content-height)" },
        },
        "accordion-up": {
          from: { height: "var(--radix-accordion-content-height)" },
          to: { height: 0 },
        },
      },
      animation: {
        "accordion-down": "accordion-down 0.2s ease-out",
        "accordion-up": "accordion-up 0.2s ease-out",
      },
    },
  },
  plugins: [require("tailwindcss-animate")],
};
