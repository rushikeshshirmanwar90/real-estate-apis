import {
  Body,
  Container,
  Head,
  Heading,
  Hr,
  Html,
  Img,
  Preview,
  Section,
  Text,
} from "@react-email/components";
import * as React from "react";

interface PaymentCommitmentEmailProps {
  type: "reminder" | "overdue";
  /** For a reminder: "Payment due today", "due tomorrow" or "due in 2 days" */
  heading?: string;
  projectName: string;
  entityLabel: string;
  vendorName?: string;
  amountDue: number;
  commitmentDateLabel: string;
}

const baseUrl =
  "https://res.cloudinary.com/dlcq8i2sc/image/upload/v1777079492/b3lp68bfx6zojimljssr.png";

const formatAmount = (amount: number) =>
  `₹${amount.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

export const PaymentCommitmentEmail = ({
  type,
  heading: reminderHeading,
  projectName,
  entityLabel,
  vendorName,
  amountDue,
  commitmentDateLabel,
}: PaymentCommitmentEmailProps) => {
  const isOverdue = type === "overdue";
  const heading = isOverdue ? "Payment overdue" : reminderHeading || "Payment due in 2 days";
  const who = vendorName ? `${entityLabel} (${vendorName})` : entityLabel;

  return (
    <Html>
      <Head />
      <Body style={main}>
        <Preview>
          {isOverdue
            ? `Overdue: ${formatAmount(amountDue)} for ${who} on ${projectName}`
            : `Due soon: ${formatAmount(amountDue)} for ${who} on ${projectName}`}
        </Preview>
        <Container style={container}>
          <Section style={coverSection}>
            <Section style={imageSection}>
              <Img src={baseUrl} width="600" height="auto" alt="Logo" />
            </Section>
            <Section style={upperSection}>
              <Heading style={h1}>{heading}</Heading>
              <Text style={mainText}>
                {isOverdue
                  ? `The payment promised for ${who} on project "${projectName}" was due on ${commitmentDateLabel} and is still not fully paid.`
                  : `A payment promised for ${who} on project "${projectName}" is due on ${commitmentDateLabel}.`}
              </Text>

              <Section style={amountSection}>
                <Text style={amountLabel}>Amount due</Text>
                <Text style={amountValue}>{formatAmount(amountDue)}</Text>
                <Text style={amountNote}>
                  {isOverdue
                    ? "Open the Xsite app to record the payment or set a new commitment date."
                    : `Please make sure this is paid by ${commitmentDateLabel}.`}
                </Text>
              </Section>

              <Text style={footerText}>
                This is an automated reminder from Xsite for outstanding vendor
                and contractor payments.
              </Text>
            </Section>
            <Hr style={hrStyle} />
          </Section>
        </Container>
      </Body>
    </Html>
  );
};

const main = {
  backgroundColor: "#fff",
  color: "#212121",
};

const container = {
  padding: "20px",
  margin: "0 auto",
  backgroundColor: "#eee",
};

const h1 = {
  color: "#333",
  fontFamily:
    "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Roboto', 'Oxygen', 'Ubuntu', 'Cantarell', 'Fira Sans', 'Droid Sans', 'Helvetica Neue', sans-serif",
  fontSize: "24px",
  fontWeight: "bold",
  marginBottom: "15px",
  textAlign: "center" as const,
};

const mainText = {
  color: "#333",
  fontFamily:
    "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Roboto', 'Oxygen', 'Ubuntu', 'Cantarell', 'Fira Sans', 'Droid Sans', 'Helvetica Neue', sans-serif",
  fontSize: "16px",
  margin: "24px 0",
  lineHeight: "1.5",
};

const imageSection = {
  backgroundColor: "#D9D9D9",
  display: "flex",
  padding: "20px 0",
  alignItems: "center",
  justifyContent: "center",
};

const amountSection = {
  backgroundColor: "#f8f9fa",
  borderRadius: "8px",
  padding: "30px",
  margin: "30px 0",
  textAlign: "center" as const,
  border: "2px solid #e9ecef",
};

const amountLabel = {
  color: "#333",
  fontFamily:
    "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Roboto', 'Oxygen', 'Ubuntu', 'Cantarell', 'Fira Sans', 'Droid Sans', 'Helvetica Neue', sans-serif",
  fontSize: "16px",
  margin: "0 0 15px 0",
  fontWeight: "500",
};

const amountValue = {
  color: "#DC2626",
  fontFamily: "monospace",
  fontSize: "32px",
  fontWeight: "bold",
  margin: "15px 0",
  padding: "15px 25px",
  backgroundColor: "#ffffff",
  borderRadius: "6px",
  border: "2px solid #DC2626",
  display: "inline-block",
};

const amountNote = {
  color: "#666",
  fontFamily:
    "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Roboto', 'Oxygen', 'Ubuntu', 'Cantarell', 'Fira Sans', 'Droid Sans', 'Helvetica Neue', sans-serif",
  fontSize: "14px",
  margin: "15px 0 0 0",
  fontStyle: "italic",
};

const footerText = {
  color: "#666",
  fontFamily:
    "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Roboto', 'Oxygen', 'Ubuntu', 'Cantarell', 'Fira Sans', 'Droid Sans', 'Helvetica Neue', sans-serif",
  fontSize: "14px",
  margin: "30px 0 0 0",
  textAlign: "center" as const,
};

const coverSection = { backgroundColor: "#fff" };

const upperSection = { padding: "25px 35px" };

const hrStyle = {
  border: "none",
  height: "1px",
  backgroundColor: "#eee",
  margin: "20px 0",
};
