import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'ShoporA — built by BuildorA',
  description: 'ShoporA, built by BuildorA. Find goods, services and work nearby, starting in Bengaluru.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
