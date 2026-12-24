import type { Metadata } from 'next';
import * as React from 'react';
import { NotFoundContent } from '../components/frame/NotFoundContent';

export const metadata: Metadata = {
  title: 'Not found · Funnel Studio',
};

export default function NotFound() {
  return <NotFoundContent />;
}
