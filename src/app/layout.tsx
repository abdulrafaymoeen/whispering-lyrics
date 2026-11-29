import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Console · Whispering Lyrics",
  description: "Legacy prototype for making lyric videos with Whisper-assisted timing.",
  referrer: "no-referrer",
  icons: {
    icon: "/icon.svg",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      {process.env.NEXT_PUBLIC_ENABLE_GOOGLE_FONTS === "true" && (
        <head>
          <link rel="preconnect" href="https://fonts.googleapis.com" />
          <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
          {/* eslint-disable-next-line @next/next/no-page-custom-font -- App Router root layout, not Pages */}
          <link
            href="https://fonts.googleapis.com/css2?family=Anton&family=Bebas+Neue&family=Caveat:wght@400;700&family=Inter:wght@400;600;800&family=Lobster&family=Montserrat:wght@400;600;800&family=Oswald:wght@400;600&family=Pacifico&family=Playfair+Display:wght@400;700;900&family=Poppins:wght@400;600;800&display=swap"
            rel="stylesheet"
          />
        </head>
      )}
      <body>{children}</body>
    </html>
  );
}
