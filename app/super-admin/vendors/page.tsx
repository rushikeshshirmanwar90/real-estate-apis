import type { Metadata } from "next"
import VendorsAdmin from "@/components/super-admin/vendors"

// /super-admin/vendors (Xsite-Vendor-Plan.md step 7)
export const metadata: Metadata = {
  title: "Vendors · Xsite super-admin",
  robots: { index: false, follow: false },
}

export default function VendorsPage() {
  return <VendorsAdmin />
}
