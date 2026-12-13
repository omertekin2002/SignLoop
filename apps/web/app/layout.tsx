import { Suspense } from "react";
import type { Metadata } from "next";
import { AuthKitProvider } from "@workos-inc/authkit-nextjs/components";
import { Inter, Instrument_Serif } from "next/font/google";
import { Toaster } from "@/components/ui/sonner";
import Providers, { WorkspaceBoundary } from "@/components/providers";
import { PrivacyNotice } from "@/components/privacy-notice";
import "./globals.css";

// Dala's typeface is the licensed PPNeueMontreal; Inter is its documented substitute. The variable
// font covers the ultra-light 200 body weight. `--font-ppneuemontreal` in globals.css picks it up.
const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
});

const signature = Instrument_Serif({
  subsets: ["latin"],
  weight: "400",
  style: "italic",
  variable: "--font-signature",
  preload: false,
});

export const metadata: Metadata = {
  title: "SignLoop",
  description: "AI Contract Analysis",
  // Icons come from the app/ file conventions: icon.svg, favicon.ico, apple-icon.png.
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={`${inter.variable} ${signature.variable}`} suppressHydrationWarning>
      <body className="font-sans antialiased bg-background text-foreground">
        <AuthKitProvider>
          <Providers>
            <div className="relative z-10">
              {children}
              <WorkspaceBoundary>
                <Suspense>
                  <PrivacyNotice />
                </Suspense>
                <Toaster />
              </WorkspaceBoundary>
            </div>
          </Providers>
        </AuthKitProvider>
      </body>
    </html>
  );
}
