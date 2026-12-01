import 'server-only';
import { randomUUID } from 'node:crypto';
import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { addDays } from '../dateRange';
import { query } from '../db';
import { SiteKey } from '../ga4';
import { collectMetrics, ReportMetrics } from './metrics';

/**
 * 日次レポートの生成 (集計 → Amazon Bedrock → 保存)。
 *
 * ・数字は collectMetrics で確定させ、AI には集計済みの JSON だけを渡す (AI に計算はさせない)。
 * ・出力は決まった形 (サマリ・気づき・打ち手) の JSON に固定し、そのまま画面に出す。
 * ・使うモデルは BEDROCK_MODEL_ID で差し替えられる (Bedrock 側でモデルの利用を有効にしておくこと)。
 */

const REGION = process.env.BEDROCK_REGION ?? process.env.AWS_REGION ?? 'ap-northeast-1';
const MODEL_ID = process.env.BEDROCK_MODEL_ID ?? 'jp.anthropic.claude-haiku-4-5-20251001-v1:0';

export class BedrockNotConfiguredError extends Error {}

export type ReportBody = {
  summary: string;
  findings: { text: string; evidence: string }[];
  actions: { text: string; reason: string }[];
};

export type AiReport = ReportBody & {
  id: string;
  reportDate: string;
  site: SiteKey;
  metrics: ReportMetrics;
  model: string;
  createdAt: string;
};

const SYSTEM = `あなたは「kulapita」というウェブサイトの運用を手伝う分析担当です。
kulapita は、マンションにお住まいの方へ暮らしのサービス（清掃・リフォーム・保険など）を紹介するサイトです。
サイトの目的は、掲載しているサービスへの送客（コンバージョン）を増やすことです。

コンバージョン（CV）は次の 2 つの合計です。
・資料請求（applications）… サービス詳細ページから申し込みフォームで送信された件数
・誘導クリック（clicks）… サービス詳細ページから掲載企業のサイトへ移動した回数

守ること:
・渡された数字だけを使う。数字を自分で計算し直したり、渡されていない値を推測で書いたりしない。
・比率や増減は、渡された値をそのまま引用する。
・断定しない。要因は「可能性がある」「〜と考えられる」と書く。
・指摘には必ず元の数字を添える。
・打ち手は、このサイトで実際にできること（掲載内容の見直し、記事からの導線、ボタンの位置や文言、キャンペーンの告知など）に限る。広告出稿のような前提の分からない施策は書かない。
・CV を増やすことを最優先に、優先度の高い順に並べる。
・日本語で、ていねいだが簡潔に書く。1 項目は 80 文字以内。`;

function userPrompt(m: ReportMetrics, past: { date: string; summary: string }[]): string {
  return [
    `# 対象日\n${m.date}（${m.weekday}曜日）`,
    `# 集計値（この数字だけを使う）\n\`\`\`json\n${JSON.stringify(m, null, 1)}\n\`\`\``,
    past.length > 0
      ? `# 直近のレポートのサマリ（同じ指摘の繰り返しを避ける）\n${past.map((p) => `- ${p.date}: ${p.summary}`).join('\n')}`
      : '',
    `# 出力\n次の JSON だけを返してください（前後に説明やコードブロックの印は付けない）。
{
  "summary": "その日の状況を 2〜3 文で。CV 合計・資料請求・誘導クリックの件数と、前週同曜日との比較を必ず含める",
  "findings": [{ "text": "気づき", "evidence": "根拠になる数字" }],
  "actions": [{ "text": "打ち手", "reason": "その理由" }]
}
findings は 3 件、actions は 2〜3 件。alerts に挙がっている点は必ず findings に含めてください。`,
  ].filter(Boolean).join('\n\n');
}

/** モデルの返事から JSON を取り出す (前後に文字が付いていても拾えるようにする) */
function parseBody(text: string): ReportBody {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < 0) throw new Error('AI の返答から JSON を取り出せませんでした');
  const raw = JSON.parse(text.slice(start, end + 1)) as Partial<ReportBody>;
  const list = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
  if (typeof raw.summary !== 'string' || !raw.summary.trim()) throw new Error('AI の返答に summary がありません');
  return {
    summary: raw.summary.trim(),
    findings: list<{ text: string; evidence: string }>(raw.findings)
      .filter((f) => typeof f?.text === 'string')
      .map((f) => ({ text: String(f.text), evidence: String(f.evidence ?? '') })),
    actions: list<{ text: string; reason: string }>(raw.actions)
      .filter((a) => typeof a?.text === 'string')
      .map((a) => ({ text: String(a.text), reason: String(a.reason ?? '') })),
  };
}

/**
 * 送る直前の安全確認。集計値だけを渡す作りだが、万一メールアドレス・電話番号らしき文字が
 * 混ざっていたら送信を止める (サービス名やページのタイトルは CMS の入力値のため)。
 */
const EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.-]+/;
const PHONE_RE = /\b0\d{1,4}-?\d{1,4}-?\d{3,4}\b/;

export function assertNoPersonalData(payload: string): void {
  if (EMAIL_RE.test(payload)) throw new Error('集計値にメールアドレスらしき文字が含まれていたため、送信を中止しました');
  if (PHONE_RE.test(payload)) throw new Error('集計値に電話番号らしき文字が含まれていたため、送信を中止しました');
}

let client: BedrockRuntimeClient | null = null;

async function invoke(prompt: string): Promise<{ body: ReportBody; inputTokens: number; outputTokens: number }> {
  client ??= new BedrockRuntimeClient({ region: REGION });
  const res = await client.send(
    new InvokeModelCommand({
      modelId: MODEL_ID,
      contentType: 'application/json',
      accept: 'application/json',
      body: JSON.stringify({
        anthropic_version: 'bedrock-2023-05-31',
        max_tokens: 2000,
        temperature: 0.2,
        system: SYSTEM,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      }),
    }),
  );
  const parsed = JSON.parse(new TextDecoder().decode(res.body)) as {
    content?: { type: string; text?: string }[];
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  const text = (parsed.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('');
  return {
    body: parseBody(text),
    inputTokens: Number(parsed.usage?.input_tokens ?? 0),
    outputTokens: Number(parsed.usage?.output_tokens ?? 0),
  };
}

/** 直近のレポートのサマリ (同じ指摘の繰り返しを避けるために渡す) */
async function recentSummaries(date: string, site: SiteKey, days = 7) {
  const { rows } = await query<{ report_date: string; summary: string }>(
    `SELECT DATE_FORMAT(report_date, '%Y-%m-%d') AS report_date, summary FROM ai_reports
     WHERE site = :site AND report_date < :date AND report_date >= :since
     ORDER BY report_date DESC`,
    { site, date, since: addDays(date, -days) },
  );
  return rows.map((r) => ({ date: r.report_date, summary: r.summary }));
}

/** 対象日のレポートを作って保存する (すでにあれば作り直して上書き) */
export async function generateReport(date: string, site: SiteKey, adminId: string | null): Promise<AiReport> {
  const metrics = await collectMetrics(date, site);
  const past = await recentSummaries(date, site);
  const prompt = userPrompt(metrics, past);
  assertNoPersonalData(prompt);
  let result: Awaited<ReturnType<typeof invoke>>;
  try {
    result = await invoke(prompt);
  } catch (e) {
    const name = (e as { name?: string }).name ?? '';
    if (name === 'AccessDeniedException' || name === 'ValidationException' || name === 'ResourceNotFoundException') {
      throw new BedrockNotConfiguredError(
        `Bedrock を呼び出せませんでした（${name}）。モデル（${MODEL_ID}）の利用が有効か、タスクロールに権限があるかを確認してください。`,
      );
    }
    throw e;
  }
  const id = randomUUID();
  await query(
    `INSERT INTO ai_reports (id, report_date, site, summary, findings, actions, metrics, model, input_tokens, output_tokens, generated_by)
     VALUES (:id, :date, :site, :summary, :findings, :actions, :metrics, :model, :inputTokens, :outputTokens, :adminId)
     ON DUPLICATE KEY UPDATE
       summary = VALUES(summary), findings = VALUES(findings), actions = VALUES(actions), metrics = VALUES(metrics),
       model = VALUES(model), input_tokens = VALUES(input_tokens), output_tokens = VALUES(output_tokens),
       generated_by = VALUES(generated_by)`,
    {
      id,
      date,
      site,
      summary: result.body.summary,
      findings: JSON.stringify(result.body.findings),
      actions: JSON.stringify(result.body.actions),
      metrics: JSON.stringify(metrics),
      model: MODEL_ID,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      adminId,
    },
  );
  return { id, reportDate: date, site, metrics, model: MODEL_ID, createdAt: new Date().toISOString(), ...result.body };
}

const parseJson = <T,>(v: unknown, fallback: T): T => {
  if (typeof v !== 'string') return (v as T) ?? fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
};

/** 保存済みのレポートを 1 件読む */
export async function findReport(date: string, site: SiteKey): Promise<AiReport | null> {
  const { rows } = await query<{
    id: string; report_date: string; summary: string; findings: unknown; actions: unknown; metrics: unknown; model: string; created_at: string;
  }>(
    `SELECT id, DATE_FORMAT(report_date, '%Y-%m-%d') AS report_date, summary, findings, actions, metrics, model, created_at
     FROM ai_reports WHERE report_date = :date AND site = :site`,
    { date, site },
  );
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    reportDate: r.report_date,
    site,
    summary: r.summary,
    findings: parseJson(r.findings, [] as ReportBody['findings']),
    actions: parseJson(r.actions, [] as ReportBody['actions']),
    metrics: parseJson(r.metrics, null as unknown as ReportMetrics),
    model: r.model,
    createdAt: r.created_at,
  };
}

/** レポートのある日付 (新しい順) */
export async function reportDates(site: SiteKey, limit = 30): Promise<string[]> {
  const { rows } = await query<{ d: string }>(
    `SELECT DATE_FORMAT(report_date, '%Y-%m-%d') AS d FROM ai_reports WHERE site = :site ORDER BY report_date DESC LIMIT :limit`,
    { site, limit },
  );
  return rows.map((r) => r.d);
}
