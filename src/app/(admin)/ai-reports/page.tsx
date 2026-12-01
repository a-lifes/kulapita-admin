import type { Metadata } from 'next';
import Link from 'next/link';
import { icons } from '@/components/icons';
import { PageHelp } from '@/components/PageHelp';
import { hasRole } from '@/lib/adminUsers';
import { requireAdmin } from '@/lib/auth/guard';
import { findReport, reportDates } from '@/lib/aiReport/generate';
import { ReportMetrics } from '@/lib/aiReport/metrics';
import { addDays, todayJst } from '@/lib/dateRange';
import { resolveSite } from '@/lib/ga4';
import { GenerateButton } from './GenerateButton';

export const metadata: Metadata = { title: '日次分析' };
export const dynamic = 'force-dynamic';

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const WEEKDAY = ['日', '月', '火', '水', '木', '金', '土'];
const fmt = (d: string) => `${Number(d.slice(5, 7))}月${Number(d.slice(8, 10))}日（${WEEKDAY[new Date(`${d}T00:00:00Z`).getUTCDay()]}）`;

/** 前週同曜日との差を「+3 件（前週 5 件）」の形で出す */
function Delta({ now, base, unit = '件' }: { now: number; base: number; unit?: string }) {
  const diff = Math.round((now - base) * 10) / 10;
  const color = diff > 0 ? 'text-emerald-700' : diff < 0 ? 'text-red-700' : 'text-slate-500';
  return (
    <span className="text-xs text-slate-500">
      <span className={color}>
        {diff > 0 ? '+' : ''}
        {diff}
        {unit}
      </span>
      <span className="ml-1">（前週 {base}{unit}）</span>
    </span>
  );
}

function Stat({ label, value, base, unit = '件' }: { label: string; value: number; base: number; unit?: string }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-800">
      <p className="text-xs text-slate-500">{label}</p>
      <p className="mt-0.5 text-2xl font-bold tabular-nums">
        {value}
        <span className="ml-0.5 text-sm font-normal text-slate-500">{unit}</span>
      </p>
      <Delta now={value} base={base} unit={unit} />
    </div>
  );
}

export default async function AiReportsPage({
  searchParams,
}: {
  searchParams: Promise<{ date?: string; site?: string }>;
}) {
  const admin = await requireAdmin();
  const sp = await searchParams;
  const site = resolveSite(sp.site);
  // 既定は前日 (当日分は GA4 が確定しない)
  const date = sp.date && YMD_RE.test(sp.date) ? sp.date : addDays(todayJst(), -1);
  const [report, dates] = await Promise.all([findReport(date, site), reportDates(site)]);
  const m: ReportMetrics | null = report?.metrics ?? null;
  const canGenerate = hasRole(admin.role, 'support');
  const link = (d: string) => `/ai-reports?date=${d}`;

  return (
    <div className="list-page">
      <div className="mb-5 flex items-center justify-between">
        <h1 className="page-title mb-0">日次分析</h1>
        <PageHelp title="日次分析">
          <p>
            前日分のアクセスとコンバージョンを集計し、AI が所見と打ち手の候補をまとめた日次レポートです。
            数字は集計で確定させたものを使っており、AI は解釈だけを行います。判断の材料としてお使いください。
          </p>
        </PageHelp>
      </div>

      {/* 日付の移動 */}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Link className="btn-sub" href={link(addDays(date, -1))}>
          <icons.chevronLeft className="h-4 w-4" />前の日
        </Link>
        <span className="px-1 font-bold">{fmt(date)}</span>
        {date < addDays(todayJst(), -1) && (
          <Link className="btn-sub" href={link(addDays(date, 1))}>
            次の日
            <icons.chevronLeft className="h-4 w-4 rotate-180" />
          </Link>
        )}
        {dates.length > 0 && (
          <span className="ml-2 text-xs text-slate-500">レポートのある日: {dates.slice(0, 7).map(fmt).join('、')}</span>
        )}
      </div>

      {canGenerate && (
        <div className="mb-4">
          <GenerateButton date={date} exists={Boolean(report)} />
        </div>
      )}

      {!report ? (
        <p className="rounded-lg border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500">
          この日のレポートはまだありません。
          {canGenerate ? '上のボタンで作成できます。' : '作成は担当者にご依頼ください。'}
        </p>
      ) : (
        <div className="space-y-4">
          {/* 主要な数字 */}
          {m && (
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-6">
              <Stat label="CV 合計" value={m.totals.cv} base={m.prevWeek.cv} />
              <Stat label="資料請求" value={m.totals.applications} base={m.prevWeek.applications} />
              <Stat label="誘導クリック" value={m.totals.clicks} base={m.prevWeek.clicks} />
              <Stat label="CV 率" value={m.totals.cvr} base={m.prevWeek.cvr} unit="%" />
              <Stat label="サービス詳細 表示" value={m.totals.servicePv} base={m.prevWeek.servicePv} unit="回" />
              <Stat label="新規会員" value={m.totals.newMembers} base={m.prevWeek.newMembers} unit="名" />
            </div>
          )}

          {/* サマリ */}
          <section className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-800">
            <h2 className="mb-2 text-sm font-bold text-brand">サマリ</h2>
            <p className="text-sm leading-relaxed">{report.summary}</p>
          </section>

          <div className="grid gap-4 lg:grid-cols-2">
            {/* 気づき */}
            <section className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-800">
              <h2 className="mb-2 text-sm font-bold text-brand">気づき</h2>
              <ul className="space-y-3">
                {report.findings.map((f, i) => (
                  <li key={i} className="text-sm">
                    <p>{f.text}</p>
                    {f.evidence && <p className="mt-0.5 text-xs text-slate-500">根拠: {f.evidence}</p>}
                  </li>
                ))}
              </ul>
            </section>

            {/* 打ち手 */}
            <section className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-800">
              <h2 className="mb-2 text-sm font-bold text-amber-700">打ち手の候補</h2>
              <ul className="space-y-3">
                {report.actions.map((a, i) => (
                  <li key={i} className="text-sm">
                    <p>{a.text}</p>
                    {a.reason && <p className="mt-0.5 text-xs text-slate-500">理由: {a.reason}</p>}
                  </li>
                ))}
              </ul>
            </section>
          </div>

          {/* サービス別 */}
          {m && m.services.length > 0 && (
            <section className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-800">
              <h2 className="mb-2 text-sm font-bold">サービス別（表示回数の多い順）</h2>
              <table className="table text-sm">
                <thead>
                  <tr>
                    <th>サービス</th>
                    <th className="text-right">表示</th>
                    <th className="text-right">資料請求</th>
                    <th className="text-right">誘導</th>
                    <th className="text-right">CV 率</th>
                  </tr>
                </thead>
                <tbody>
                  {m.services.map((s) => (
                    <tr key={s.slug}>
                      <td>{s.name}</td>
                      <td className="text-right tabular-nums">{s.pv}</td>
                      <td className="text-right tabular-nums">{s.applications}</td>
                      <td className="text-right tabular-nums">{s.clicks}</td>
                      <td className="text-right tabular-nums">{s.cvr}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}

          {/* 機械的に選んだ注目点 */}
          {m && m.alerts.length > 0 && (
            <section className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm dark:border-slate-700 dark:bg-slate-800">
              <h2 className="mb-2 text-sm font-bold">しきい値で選ばれた注目点</h2>
              <ul className="list-disc space-y-1 pl-5 text-slate-600 dark:text-slate-300">
                {m.alerts.map((a, i) => (
                  <li key={i}>{a}</li>
                ))}
              </ul>
            </section>
          )}

          <p className="text-xs text-slate-500">
            モデル: {report.model} ／ 作成: {new Date(report.createdAt).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })}
          </p>
        </div>
      )}
    </div>
  );
}
