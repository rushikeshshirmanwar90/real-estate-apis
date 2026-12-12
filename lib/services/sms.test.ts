// MSG91 Flow SMS (Xsite-Vendor-Plan.md step 14), with fetch replaced.
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import { sendSms, smsConfigured } from "./sms";

const env = { ...process.env };
const fetchMock = jest.fn();

beforeEach(() => {
  process.env.MSG91_AUTH_KEY = "key-123";
  process.env.MSG91_INVITE_TEMPLATE_ID = "tmpl-9";
  fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200, json: async () => ({ type: "success" }) });
  global.fetch = fetchMock as unknown as typeof fetch;
});
afterAll(() => {
  process.env = env;
});

it("sends the template to the number with +91 and the variables", async () => {
  await expect(sendSms("supplierInvite", "9876543210", { builder: "Om Builders", link: "https://x" })).resolves.toEqual({ sent: true });
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe("https://control.msg91.com/api/v5/flow");
  expect(init.headers.authkey).toBe("key-123");
  expect(JSON.parse(init.body)).toEqual({
    template_id: "tmpl-9",
    short_url: "0",
    recipients: [{ mobiles: "919876543210", builder: "Om Builders", link: "https://x" }],
  });
});

it("is off when the env variables aren't set", async () => {
  delete process.env.MSG91_INVITE_TEMPLATE_ID;
  expect(smsConfigured("supplierInvite")).toBe(false);
  await expect(sendSms("supplierInvite", "9876543210", {})).resolves.toEqual({ sent: false, reason: "not_configured" });
  expect(fetchMock).not.toHaveBeenCalled();
});

it("reports a failure without throwing", async () => {
  fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ type: "error", message: "Invalid template" }) });
  await expect(sendSms("supplierInvite", "9876543210", {})).resolves.toEqual({ sent: false, reason: "failed" });
  fetchMock.mockRejectedValueOnce(new Error("network"));
  await expect(sendSms("supplierInvite", "9876543210", {})).resolves.toEqual({ sent: false, reason: "failed" });
});
