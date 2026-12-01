'use server';

import { revalidatePath } from 'next/cache';
import { writeAudit } from '@/lib/audit';
import { requireAdmin } from '@/lib/auth/guard';
import { BedrockNotConfiguredError, generateReport } from '@/lib/aiReport/generate';
import { resolveSite } from '@/lib/ga4';
import { todayJst } from '@/lib/dateRange';

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

export type GenerateResult = { ok: true } | { ok: false; error: string };

/** 対象日のレポートを作り直す (手動生成。日次の自動実行と同じ処理を呼ぶ) */
export async function generateReportAction(date: string, siteValue?: string): Promise<GenerateResult> {
  const admin = await requireAdmin('support');
  if (!YMD_RE.test(date)) return { ok: false, error: '日付の指定が不正です' };
  if (date >= todayJst()) return { ok: false, error: '当日分は GA4 の数字が確定しないため、前日までを対象にしてください' };
  const site = resolveSite(siteValue);
  try {
    await generateReport(date, site, admin.id);
  } catch (e) {
    if (e instanceof BedrockNotConfiguredError) return { ok: false, error: e.message };
    console.error('[ai-report] 生成に失敗しました', e instanceof Error ? e.message : e);
    return { ok: false, error: 'レポートを生成できませんでした。時間をおいて、もう一度お試しください' };
  }
  await writeAudit({ admin, action: 'ai_report.generate', diff: { date, site } });
  revalidatePath('/ai-reports');
  revalidatePath('/');
  return { ok: true };
}
