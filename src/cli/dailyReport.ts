/**
 * 日次分析レポートの自動生成 (毎朝 1 回、ECS のスケジュール実行から呼ばれる)。
 *
 *   node dist/daily-report.cjs            … 前日分を作る
 *   node dist/daily-report.cjs 2026-12-01 … 日付を指定して作り直す
 *
 * 管理画面の「作成」ボタンと同じ処理を呼ぶ。HTTP を通らないので、
 * 管理画面の IP 制限 (WAF) の影響を受けない。
 */
import { generateReport } from '../lib/aiReport/generate';
import { addDays, todayJst } from '../lib/dateRange';
import { currentStage } from '../lib/stage';

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

async function main() {
  const arg = process.argv[2];
  if (arg && !YMD_RE.test(arg)) {
    console.error('日付は YYYY-MM-DD で指定してください');
    process.exit(1);
  }
  const date = arg ?? addDays(todayJst(), -1);
  const site = currentStage();
  console.log(`[daily-report] ${date} (${site}) のレポートを作ります`);
  const report = await generateReport(date, site, null);
  console.log(`[daily-report] 作成しました: ${report.summary}`);
}

main().catch((e) => {
  console.error('[daily-report] 失敗しました:', e instanceof Error ? e.stack ?? e.message : e);
  process.exit(1);
});
