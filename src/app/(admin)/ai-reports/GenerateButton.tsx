'use client';

import { useState, useTransition } from 'react';
import { icons } from '@/components/icons';
import { toast } from '@/components/Toaster';
import { generateReportAction } from './actions';

/** 対象日のレポートを作り直すボタン (support 以上) */
export function GenerateButton({ date, exists }: { date: string; exists: boolean }) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const run = () => {
    setError(null);
    startTransition(async () => {
      const res = await generateReportAction(date);
      if (res.ok) toast.success('レポートを作成しました');
      else setError(res.error);
    });
  };

  return (
    <div className="text-right">
      <button type="button" className="btn-sub" onClick={run} disabled={pending}>
        <icons.dice className="h-4 w-4" />
        {pending ? '作成中…' : exists ? 'もう一度作成する' : 'この日のレポートを作成する'}
      </button>
      {error && <p className="mt-2 text-sm text-red-700">{error}</p>}
    </div>
  );
}
