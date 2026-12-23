import React from 'react';
import type { Metadata } from 'next';
import Link from 'next/link';
import Image from 'next/image';

// Public page linked from Google Play's Data safety form ("Delete account URL" and
// "Delete data URL" = /delete-account#delete-data). It must open without a login.

const CONTACT_EMAIL = 'growwithexponentor@gmail.com';

export const metadata: Metadata = {
  title: 'Delete your Xsite account or data',
  description: 'How to ask Xsite to delete your account, or only some of your data.',
};

const mailto = (subject: string, body: string) =>
  `mailto:${CONTACT_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;

const ACCOUNT_MAIL = mailto(
  'Delete my Xsite account',
  'Please delete my Xsite account.\n\nLogin email:\nAccount type (Builder / Staff / Vendor / Customer):\n'
);
const DATA_MAIL = mailto(
  'Delete my Xsite data',
  'Please delete the data below and keep my account open.\n\nLogin email:\nAccount type (Builder / Staff / Vendor / Customer):\nData to delete:\n'
);

const deletedByAccount = [
  { who: 'Everyone', what: 'Your login, password, name, email, phone number and notification tokens' },
  { who: 'Vendors', what: 'Shop profile, address and location, GSTIN, UPI and bank details, products, photos and stock' },
  { who: 'Customers', what: 'Your customer profile, customer QR code and the link to your flat or house' },
  { who: 'Staff', what: 'Your staff profile and your access to projects' },
  { who: 'Builders', what: 'Company profile, projects, materials, labour, costs, reports and photos' },
];

const buttonClass =
  'inline-block bg-blue-600 text-white px-6 py-3 rounded-lg hover:bg-blue-700 transition-colors font-medium';

function EmailLink() {
  return (
    <a href={`mailto:${CONTACT_EMAIL}`} className="text-blue-600 hover:text-blue-800 font-medium break-all">
      {CONTACT_EMAIL}
    </a>
  );
}

export default function DeleteAccountPage() {
  return (
    <div className="min-h-screen bg-gray-50 py-12 px-4 sm:px-6 lg:px-8">
      <div className="max-w-4xl mx-auto">
        <div className="mb-6 flex items-center">
          <Image src="/images/xsite/logo.png" alt="" width={32} height={32} className="mr-2" />
          <span className="text-xl font-bold text-blue-600">Xsite</span>
        </div>

        <div className="bg-white shadow-lg rounded-lg overflow-hidden">
          <div className="bg-blue-600 px-6 py-8 text-center">
            <h1 className="text-3xl font-bold text-white mb-2">Delete your Xsite account or data</h1>
            <p className="text-blue-100 text-lg">For builders, staff, vendors and customers using the Xsite app</p>
          </div>

          <div className="px-6 py-8 space-y-10 text-gray-700 leading-relaxed">
            <section id="delete-account">
              <h2 className="text-2xl font-semibold text-gray-800 mb-4">Delete your account</h2>
              <ol className="list-decimal ml-6 space-y-2 mb-6">
                <li>
                  Send an email to <EmailLink /> with the subject <strong>Delete my Xsite account</strong>.
                </li>
                <li>Send it from the email address you use to log in to Xsite, so we know the request is yours.</li>
                <li>Tell us your account type: builder, staff, vendor or customer.</li>
                <li>We may reply to confirm the request. We then delete your account within 30 days and email you when it is done.</li>
              </ol>
              <a href={ACCOUNT_MAIL} className={buttonClass}>Email a request to delete my account</a>
              <p className="mt-4">Deleting an account is permanent. It cannot be restored.</p>
            </section>

            <section id="delete-data">
              <h2 className="text-2xl font-semibold text-gray-800 mb-4">Delete some data and keep your account</h2>
              <p className="mb-4">You can ask us to delete some or all of your data without deleting your account.</p>
              <ol className="list-decimal ml-6 space-y-2 mb-4">
                <li>
                  Send an email to <EmailLink /> with the subject <strong>Delete my Xsite data</strong>, from your login email address.
                </li>
                <li>Tell us what to delete. For example: photos, shop location, bank or UPI details, products, or a project.</li>
                <li>We delete it within 30 days and email you when it is done.</li>
              </ol>
              <p className="mb-6">
                Your account needs a name, email and phone number to work. To remove those, delete your account.
              </p>
              <a href={DATA_MAIL} className={buttonClass}>Email a request to delete my data</a>
            </section>

            <section>
              <h2 className="text-2xl font-semibold text-gray-800 mb-4">What is deleted with your account</h2>
              <dl className="divide-y divide-gray-200">
                {deletedByAccount.map(({ who, what }) => (
                  <div key={who} className="py-3 sm:flex">
                    <dt className="font-semibold text-gray-800 sm:w-36 sm:shrink-0">{who}</dt>
                    <dd>{what}</dd>
                  </div>
                ))}
              </dl>
            </section>

            <section>
              <h2 className="text-2xl font-semibold text-gray-800 mb-4">What may be kept</h2>
              <ul className="list-disc ml-6 space-y-2">
                <li>
                  Orders, bills and payment records shared with another business, because they are also that business&apos;s
                  records. They are kept while that business uses Xsite, or for as long as tax and accounting law requires.
                </li>
                <li>
                  Entries that staff added to a builder&apos;s project, and a buyer&apos;s booking details entered by the builder.
                  These belong to the builder&apos;s project records and are kept until the builder deletes them.
                </li>
              </ul>
            </section>

            <section>
              <h2 className="text-2xl font-semibold text-gray-800 mb-4">Need help?</h2>
              <p>
                Email <EmailLink />. You can also read our{' '}
                <Link href="/privacy-policy" className="text-blue-600 hover:text-blue-800 font-medium">Privacy Policy</Link>.
              </p>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
