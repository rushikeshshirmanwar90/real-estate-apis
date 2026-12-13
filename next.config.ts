import type { NextConfig } from "next";

const nextConfig: NextConfig = {

  output: "standalone",

  // Files read at runtime that the standalone build can't find by itself
  outputFileTracingIncludes: {
    // Materials master list for vendor catalogues (Xsite-Vendor-Plan.md step 11)
    "/api/vendor/**": ["./data/materials-master.csv"],
  },

  eslint: {
    ignoreDuringBuilds: true,
  },

  typescript: {
    ignoreBuildErrors: true,
  },

  serverExternalPackages: [
    "mongoose",
    "ioredis",
    "bcrypt",
    "nodemailer",
    "jimp",
    "jsonwebtoken",
    "expo-server-sdk",
    "node-fetch",
    "resend",
    // Headless Chrome for report PDFs is loaded at runtime, not bundled.
    "puppeteer-core",
  ],

  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "res.cloudinary.com",
      },
    ],
  },

  // CORS is handled per-origin in proxy.ts (only allowlisted origins are echoed back)
};

export default nextConfig;