import { Body, Container, Head, Heading, Hr, Html, Img, Preview, Section, Text } from "@react-email/components";
import * as React from "react";

// Emails for vendor (shop) accounts, Xsite-Vendor-Plan.md step 7:
//   VendorAccountEmail     → to the vendor when the super-admin suspends or reactivates the shop
//   VendorLiveDigestEmail  → to the super-admin once a day, listing shops that went live
//   VendorInviteEmail      → to a supplier a builder invites to Xsite (step 14)

const logoUrl = "https://res.cloudinary.com/dlcq8i2sc/image/upload/v1777079492/b3lp68bfx6zojimljssr.png";

export const VendorAccountEmail = ({
  kind,
  shopName,
  reason,
  isLive,
}: {
  kind: "suspended" | "reactivated";
  shopName: string;
  reason?: string;
  /** reactivated only: whether the shop went straight back to live */
  isLive?: boolean;
}) => {
  const suspended = kind === "suspended";
  return (
    <Html>
      <Head />
      <Body style={main}>
        <Preview>{suspended ? `${shopName} has been suspended on Xsite` : `${shopName} is active on Xsite again`}</Preview>
        <Container style={container}>
          <Section style={cover}>
            <Section style={imageSection}>
              <Img src={logoUrl} width="600" height="auto" alt="Xsite" />
            </Section>
            <Section style={upper}>
              <Heading style={h1}>{suspended ? "Your shop has been suspended" : "Your shop is active again"}</Heading>
              {suspended ? (
                <>
                  <Text style={text}>
                    {shopName} is no longer visible to builders on Xsite, and you have been signed out of the app.
                  </Text>
                  {!!reason && (
                    <Section style={box}>
                      <Text style={boxLabel}>Reason</Text>
                      <Text style={boxValue}>{reason}</Text>
                    </Section>
                  )}
                  <Text style={text}>If you think this is a mistake, reply to this email and we will look into it.</Text>
                </>
              ) : (
                <Text style={text}>
                  {isLive
                    ? `${shopName} is live again. Builders near you can find your shop. Log in to the Xsite app to continue.`
                    : `You can log in to the Xsite app again. ${shopName} goes live for builders once its GSTIN is added in Profile.`}
                </Text>
              )}
              <Text style={footer}>This message was sent by the Xsite team.</Text>
            </Section>
            <Hr style={hr} />
          </Section>
        </Container>
      </Body>
    </Html>
  );
};

export interface LiveVendorRow {
  shopName: string;
  ownerName: string;
  email: string;
  phone: string;
  city: string;
  gstin: string;
  liveAt: string;
}

export const VendorLiveDigestEmail = ({ dayLabel, vendors }: { dayLabel: string; vendors: LiveVendorRow[] }) => (
  <Html>
    <Head />
    <Body style={main}>
      <Preview>{`${vendors.length} shop${vendors.length === 1 ? "" : "s"} went live on Xsite on ${dayLabel}`}</Preview>
      <Container style={container}>
        <Section style={cover}>
          <Section style={upper}>
            <Heading style={h1}>
              {vendors.length} new shop{vendors.length === 1 ? "" : "s"} live on {dayLabel}
            </Heading>
            <Text style={text}>
              These vendors went live automatically (email verified and a valid GSTIN). Check them in the
              super-admin Vendors page and suspend any that look wrong.
            </Text>
            {vendors.map((v) => (
              <Section key={`${v.email}-${v.liveAt}`} style={row}>
                <Text style={rowTitle}>
                  {v.shopName} · {v.city}
                </Text>
                <Text style={rowMeta}>
                  {v.ownerName} · {v.phone} · {v.email}
                </Text>
                <Text style={rowMeta}>
                  GSTIN {v.gstin} · live at {v.liveAt}
                </Text>
              </Section>
            ))}
          </Section>
        </Section>
      </Container>
    </Body>
  </Html>
);

export const VendorInviteEmail = ({
  builderName,
  supplierName,
  appUrl,
}: {
  builderName: string;
  supplierName: string;
  appUrl: string;
}) => (
  <Html>
    <Head />
    <Body style={main}>
      <Preview>{`${builderName} wants to order material from you on Xsite`}</Preview>
      <Container style={container}>
        <Section style={cover}>
          <Section style={imageSection}>
            <Img src={logoUrl} width="600" height="auto" alt="Xsite" />
          </Section>
          <Section style={upper}>
            <Heading style={h1}>{builderName} invited you to Xsite</Heading>
            <Text style={text}>Hello {supplierName},</Text>
            <Text style={text}>
              {builderName} uses Xsite to run their construction sites and would like to order material from your shop
              through the app. You get orders with the site address and quantities, update your stock from your phone, and
              builders near you can find your shop too.
            </Text>
            <Section style={box}>
              <Text style={boxLabel}>How to join (free)</Text>
              <Text style={boxValue}>1. Install the Xsite app: {appUrl}</Text>
              <Text style={boxValue}>2. On the login screen, tap &quot;Register as Vendor&quot;.</Text>
              <Text style={boxValue}>3. Use this email address, so {builderName} finds you straight away.</Text>
            </Section>
            <Text style={footer}>This message was sent by Xsite on behalf of {builderName}. If you weren&apos;t expecting it, you can ignore it.</Text>
          </Section>
          <Hr style={hr} />
        </Section>
      </Container>
    </Body>
  </Html>
);

const font =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Roboto', 'Oxygen', 'Ubuntu', 'Cantarell', 'Fira Sans', 'Droid Sans', 'Helvetica Neue', sans-serif";
const main = { backgroundColor: "#fff", color: "#212121" };
const container = { padding: "20px", margin: "0 auto", backgroundColor: "#eee" };
const cover = { backgroundColor: "#fff" };
const imageSection = { backgroundColor: "#D9D9D9", display: "flex", padding: "20px 0", alignItems: "center", justifyContent: "center" };
const upper = { padding: "25px 35px" };
const h1 = { color: "#333", fontFamily: font, fontSize: "22px", fontWeight: "bold", marginBottom: "15px" };
const text = { color: "#333", fontFamily: font, fontSize: "16px", margin: "16px 0", lineHeight: "1.5" };
const box = { backgroundColor: "#f8f9fa", borderRadius: "8px", padding: "16px 20px", border: "1px solid #e9ecef" };
const boxLabel = { color: "#666", fontFamily: font, fontSize: "13px", margin: "0 0 4px 0", fontWeight: "600" };
const boxValue = { color: "#333", fontFamily: font, fontSize: "15px", margin: 0 };
const row = { borderTop: "1px solid #e9ecef", padding: "12px 0" };
const rowTitle = { color: "#333", fontFamily: font, fontSize: "15px", fontWeight: "bold", margin: "0 0 4px 0" };
const rowMeta = { color: "#666", fontFamily: font, fontSize: "13px", margin: "0" };
const footer = { color: "#666", fontFamily: font, fontSize: "14px", margin: "30px 0 0 0" };
const hr = { border: "none", height: "1px", backgroundColor: "#eee", margin: "20px 0" };
