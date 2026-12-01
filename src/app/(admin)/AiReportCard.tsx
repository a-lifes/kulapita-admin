import Link from 'next/link';
import { findReport } from '@/lib/aiReport/generate';
import { addDays, todayJst } from '@/lib/dateRange';
import { SiteKey } from '@/lib/ga4';

/**
 * ダッシュボードの「今日の分析」。
 * 前日分のレポートがあればサマリと気づきを出し、無ければ日次分析の画面へ誘導する。
 */
export async function AiReportCard({ site }: { site: SiteKey }) {
  const date = addDays(todayJst(), -1);
  const report = await findReport(date, site).catch(() => null);
  const md = Number(date.slice(5, 7)) + '月' + Number(date.slice(8, 10)) + '日';

  return (
    <section className="card mt-6 py-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="font-bold">今日の分析（{md}分）</h2>
        <Link className="btn-sub" href="/ai-reports">くわしく見る</Link>
      </div>
      {!report ? (
        <p className="text-sm text-slate-500">
          前日分のレポートはまだありません。日次分析の画面から作成できます。
        </p>
      ) : (
        <div className="space-y-3">
          <p className="text-sm leading-relaxed">{report.summary}</p>
          {report.findings.length > 0 && (
            <ul className="list-disc space-y-1 pl-5 text-sm text-slate-600 dark:text-slate-300">
              {report.findings.slice(0, 3).map((f, i) => (
                <li key={i}>{f.text}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
