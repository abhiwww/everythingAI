import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'Askora',
  description: 'Askora — Your needs. The right people. A chat-first marketplace, starting in Bengaluru.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
