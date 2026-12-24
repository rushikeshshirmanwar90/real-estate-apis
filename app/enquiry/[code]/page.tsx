import { cache } from "react";
import type { Metadata } from "next";
import { EnquiryChat } from "@/components/leads/enquiry-chat";
import { enquiryCompany } from "@/lib/services/leadChat";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ code: string }> };
const load = cache(enquiryCompany);

export const generateMetadata = async ({ params }: Props): Promise<Metadata> => {
  const company = await load((await params).code);
  return company
    ? { title: `Find your home | ${company.name}`, description: `See homes for sale by ${company.name} that fit your budget, and book a site visit.` }
    : { title: "Page not available", description: "" };
};

export default async function EnquiryPage({ params }: Props) {
  const { code } = await params;
  const company = await load(code);
  if (!company) {
    return (
      <main className="mx-auto max-w-md px-phi-lg py-phi-2xl text-center">
        <h1 className="text-phi-title2 font-semibold">This page isn&apos;t available</h1>
        <p className="mt-phi-2xs text-phi-body text-muted-foreground">The link may be wrong, or the company has closed its enquiry page. Please contact them directly.</p>
      </main>
    );
  }
  return <EnquiryChat code={code} company={{ name: company.name, logo: company.logo }} />;
}
