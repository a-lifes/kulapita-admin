import 'server-only';
import { addDays, jstStartAsUtc } from '../dateRange';
import { query } from '../db';
import { loginPopupStats, pageViewsByPath, SiteKey, SITES } from '../ga4';

/**
 * 日次分析AIエージェントが使う集計値。
 *
 * ⚠ ここで出した数字が「正」。AI には下の JSON をそのまま渡し、計算はさせない。
 * ⚠ 個人情報は含めない (氏名・連絡先・会員番号は集計にも渡さない)。
 *
 * コンバージョン (CV) = 資料請求 (service_applications) + 外部サイトへの誘導 (outbound_clicks)。
 * サイトの目的がサービスへの送客のため、この 2 つを主指標として扱う。
 */

/** 1 日分の数字 */
export type DayTotals = {
  /** 資料請求 */
  applications: number;
  /** 外部サイトへの誘導クリック */
  clicks: number;
  /** CV 合計 (資料請求 + 誘導) */
  cv: number;
  /** サイト全体の表示回数 */
  pv: number;
  /** サイト全体のユーザー数 */
  users: number;
  /** サービス詳細ページの表示回数 */
  servicePv: number;
  /** CV 率 (%) = CV ÷ サービス詳細ページの表示回数 */
  cvr: number;
  /** ログイン回数 */
  logins: number;
  /** ログインした人数 */
  loginUsers: number;
  /** 新規会員数 */
  newMembers: number;
  /** ログイン案内ポップアップの表示回数 */
  popupViews: number;
  /** お問い合わせ */
  contacts: number;
  /** プレゼント応募 */
  presents: number;
};

/** サービス別の内訳 */
export type ServiceRow = {
  slug: string;
  name: string;
  pv: number;
  applications: number;
  clicks: number;
  cv: number;
  cvr: number;
};

export type ReportMetrics = {
  date: string;
  weekday: string;
  site: SiteKey;
  totals: DayTotals;
  /** 前週の同じ曜日 */
  prevWeek: DayTotals;
  /** 直近 4 週の同じ曜日の平均 */
  avg4w: DayTotals;
  /** 直近 7 日の合計と、その前の 7 日の合計 */
  week: { cv: number; prevCv: number };
  services: ServiceRow[];
  topPages: { path: string; title: string; views: number }[];
  /** しきい値で機械的に選んだ「見るべき点」 */
  alerts: string[];
};

const WEEKDAY = ['日', '月', '火', '水', '木', '金', '土'];
const round1 = (n: number) => Math.round(n * 10) / 10;

/** /service/<slug> のときだけ slug を返す */
function serviceSlug(path: string): string | null {
  const m = /^\/service\/([^/?#]+)\/?$/.exec(path.split('?')[0]);
  return m ? decodeURIComponent(m[1]) : null;
}

/** 日本時間のその日 1 日分 (00:00〜翌 00:00) */
function dayRange(date: string) {
  return { start: jstStartAsUtc(date), end: jstStartAsUtc(addDays(date, 1)) };
}

async function countsFromDb(date: string, site: SiteKey) {
  const { start, end } = dayRange(date);
  const hostParams = Object.fromEntries(SITES[site].hosts.map((h, i) => [`host${i}`, h]));
  const hostList = SITES[site].hosts.map((_, i) => `:host${i}`).join(', ');
  const [apps, clicks, contacts, presents, logins, members] = await Promise.all([
    query<{ n: number }>(
      'SELECT COUNT(*) AS n FROM service_applications WHERE created_at >= :start AND created_at < :end AND deleted_at IS NULL',
      { start, end },
    ),
    query<{ n: number }>('SELECT COUNT(*) AS n FROM outbound_clicks WHERE created_at >= :start AND created_at < :end', { start, end }),
    query<{ n: number }>(
      'SELECT COUNT(*) AS n FROM contacts WHERE created_at >= :start AND created_at < :end AND deleted_at IS NULL',
      { start, end },
    ),
    query<{ n: number }>('SELECT COUNT(*) AS n FROM present_applications WHERE created_at >= :start AND created_at < :end', { start, end }),
    query<{ n: number; u: number }>(
      `SELECT COUNT(*) AS n, COUNT(DISTINCT user_id) AS u FROM member_logins
       WHERE created_at >= :start AND created_at < :end AND site_host IN (${hostList})`,
      { start, end, ...hostParams },
    ),
    query<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE created_at >= :start AND created_at < :end', { start, end }),
  ]);
  return {
    applications: Number(apps.rows[0]?.n ?? 0),
    clicks: Number(clicks.rows[0]?.n ?? 0),
    contacts: Number(contacts.rows[0]?.n ?? 0),
    presents: Number(presents.rows[0]?.n ?? 0),
    logins: Number(logins.rows[0]?.n ?? 0),
    loginUsers: Number(logins.rows[0]?.u ?? 0),
    newMembers: Number(members.rows[0]?.n ?? 0),
  };
}

/** GA4 が取れないときは 0 として扱い、レポートにその旨を書けるようにする */
async function viewsFromGa4(date: string, site: SiteKey) {
  try {
    const [pages, popup] = await Promise.all([
      pageViewsByPath(site, date, date),
      loginPopupStats(site, date, date).catch(() => null),
    ]);
    const pv = pages.reduce((n, r) => n + r.views, 0);
    const users = pages.reduce((n, r) => n + r.users, 0);
    const byService = new Map<string, number>();
    const titles = new Map<string, string>();
    let servicePv = 0;
    for (const r of pages) {
      const slug = serviceSlug(r.path);
      if (!slug) continue;
      servicePv += r.views;
      byService.set(slug, (byService.get(slug) ?? 0) + r.views);
      if (r.title) titles.set(slug, r.title.replace(/\s*[|｜].*$/, '').trim());
    }
    return {
      ok: true as const,
      pv,
      users,
      servicePv,
      byService,
      titles,
      popupViews: popup?.total.count ?? 0,
      // クエリ文字列は落とす (万一の個人情報の混入を避ける)
      topPages: pages.slice(0, 10).map((r) => ({ path: r.path.split('?')[0], title: r.title, views: r.views })),
    };
  } catch (e) {
    console.error('[ai-report] GA4 を取得できませんでした', e instanceof Error ? e.message : e);
    return {
      ok: false as const,
      pv: 0, users: 0, servicePv: 0,
      byService: new Map<string, number>(), titles: new Map<string, string>(),
      popupViews: 0, topPages: [] as { path: string; title: string; views: number }[],
    };
  }
}

async function totalsFor(date: string, site: SiteKey): Promise<DayTotals> {
  const [db, ga] = await Promise.all([countsFromDb(date, site), viewsFromGa4(date, site)]);
  const cv = db.applications + db.clicks;
  return {
    applications: db.applications,
    clicks: db.clicks,
    cv,
    pv: ga.pv,
    users: ga.users,
    servicePv: ga.servicePv,
    cvr: ga.servicePv > 0 ? round1((cv / ga.servicePv) * 100) : 0,
    logins: db.logins,
    loginUsers: db.loginUsers,
    newMembers: db.newMembers,
    popupViews: ga.popupViews,
    contacts: db.contacts,
    presents: db.presents,
  };
}

const average = (list: DayTotals[]): DayTotals => {
  const keys = Object.keys(list[0]) as (keyof DayTotals)[];
  const out = {} as DayTotals;
  for (const k of keys) out[k] = round1(list.reduce((n, d) => n + d[k], 0) / list.length);
  return out;
};

/** サービス別の内訳 (表示回数の多い順) */
async function serviceRows(date: string, ga: Awaited<ReturnType<typeof viewsFromGa4>>): Promise<ServiceRow[]> {
  const { start, end } = dayRange(date);
  const [apps, clicks] = await Promise.all([
    // 申し込みは service_url (…/service/<slug>) から slug を取り出す
    query<{ slug: string; name: string; n: number }>(
      `SELECT TRIM(TRAILING '/' FROM SUBSTRING_INDEX(service_url, '/service/', -1)) AS slug,
              MAX(service_name) AS name, COUNT(*) AS n
       FROM service_applications
       WHERE created_at >= :start AND created_at < :end AND deleted_at IS NULL AND service_url LIKE '%/service/%'
       GROUP BY slug`,
      { start, end },
    ),
    query<{ slug: string; name: string; n: number }>(
      `SELECT service_slug AS slug, MAX(service_name) AS name, COUNT(*) AS n
       FROM outbound_clicks WHERE created_at >= :start AND created_at < :end GROUP BY service_slug`,
      { start, end },
    ),
  ]);
  const rows = new Map<string, ServiceRow>();
  const ensure = (slug: string, name?: string) => {
    const cur = rows.get(slug) ?? { slug, name: name || ga.titles.get(slug) || slug, pv: 0, applications: 0, clicks: 0, cv: 0, cvr: 0 };
    if (!rows.has(slug)) rows.set(slug, cur);
    if (name && (cur.name === slug || !cur.name)) cur.name = name;
    return cur;
  };
  for (const [slug, pv] of ga.byService) ensure(slug).pv = pv;
  for (const r of apps.rows) ensure(r.slug, r.name).applications = Number(r.n);
  for (const r of clicks.rows) ensure(r.slug, r.name).clicks = Number(r.n);
  return [...rows.values()]
    .map((r) => ({ ...r, cv: r.applications + r.clicks, cvr: r.pv > 0 ? round1(((r.applications + r.clicks) / r.pv) * 100) : 0 }))
    .sort((a, b) => b.pv - a.pv || b.cv - a.cv)
    .slice(0, 10);
}

/** 直近 7 日の CV 合計 */
async function weekCv(date: string): Promise<number> {
  const start = jstStartAsUtc(addDays(date, -6));
  const end = jstStartAsUtc(addDays(date, 1));
  const [apps, clicks] = await Promise.all([
    query<{ n: number }>(
      'SELECT COUNT(*) AS n FROM service_applications WHERE created_at >= :start AND created_at < :end AND deleted_at IS NULL',
      { start, end },
    ),
    query<{ n: number }>('SELECT COUNT(*) AS n FROM outbound_clicks WHERE created_at >= :start AND created_at < :end', { start, end }),
  ]);
  return Number(apps.rows[0]?.n ?? 0) + Number(clicks.rows[0]?.n ?? 0);
}

/**
 * しきい値で「見るべき点」を選ぶ (AI ではなく数字で決める)。
 * 件数が小さい日に比率だけで騒がないよう、実数の下限もあわせて見る。
 */
function buildAlerts(m: Omit<ReportMetrics, 'alerts'>): string[] {
  const out: string[] = [];
  const diff = (now: number, base: number) => (base > 0 ? Math.round(((now - base) / base) * 100) : null);
  const cvDiff = diff(m.totals.cv, m.prevWeek.cv);
  if (cvDiff !== null && Math.abs(cvDiff) >= 30 && Math.abs(m.totals.cv - m.prevWeek.cv) >= 3) {
    out.push(`CV 合計が前週同曜日比 ${cvDiff > 0 ? '+' : ''}${cvDiff}%（${m.prevWeek.cv} → ${m.totals.cv} 件）`);
  }
  const appDiff = diff(m.totals.applications, m.prevWeek.applications);
  if (appDiff !== null && Math.abs(appDiff) >= 30 && Math.abs(m.totals.applications - m.prevWeek.applications) >= 2) {
    out.push(`資料請求が前週同曜日比 ${appDiff > 0 ? '+' : ''}${appDiff}%（${m.prevWeek.applications} → ${m.totals.applications} 件）`);
  }
  const clickDiff = diff(m.totals.clicks, m.prevWeek.clicks);
  if (clickDiff !== null && Math.abs(clickDiff) >= 30 && Math.abs(m.totals.clicks - m.prevWeek.clicks) >= 3) {
    out.push(`誘導クリックが前週同曜日比 ${clickDiff > 0 ? '+' : ''}${clickDiff}%（${m.prevWeek.clicks} → ${m.totals.clicks} 件）`);
  }
  const cvrDiff = diff(m.totals.cvr, m.avg4w.cvr);
  if (cvrDiff !== null && Math.abs(cvrDiff) >= 30 && m.totals.servicePv >= 50) {
    out.push(`CV 率が直近 4 週の同曜日平均比 ${cvrDiff > 0 ? '+' : ''}${cvrDiff}%（${m.avg4w.cvr}% → ${m.totals.cvr}%）`);
  }
  for (const s of m.services) {
    if (s.pv >= 50 && s.cv === 0) out.push(`「${s.name}」は表示 ${s.pv} 回に対して CV が 0 件`);
    else if (s.pv >= 100 && s.cvr < 1) out.push(`「${s.name}」は表示 ${s.pv} 回に対して CV 率 ${s.cvr}%（1% 未満）`);
  }
  /*
   * 「いつもはあるのに 0 件」の検知。
   * 不具合で受付が止まっていても気づけるように、普段の平均と比べて 0 の日を必ず拾う
   * (2026-12 にプレゼント応募が止まったとき、気づくのに 1 日かかったため)。
   */
  const zeroCheck = (label: string, now: number, avg: number, floor: number) => {
    if (now === 0 && avg >= floor) {
      out.push(`${label}が 0 件（直近 4 週の同曜日平均 ${avg} 件）。受付が止まっていないか確認してください`);
    }
  };
  zeroCheck('資料請求', m.totals.applications, m.avg4w.applications, 1);
  zeroCheck('誘導クリック', m.totals.clicks, m.avg4w.clicks, 3);
  zeroCheck('プレゼント応募', m.totals.presents, m.avg4w.presents, 1);
  zeroCheck('ログイン', m.totals.logins, m.avg4w.logins, 3);

  if (m.totals.popupViews > 0 && m.totals.newMembers === 0 && m.totals.popupViews >= 10) {
    out.push(`ログイン案内のポップアップが ${m.totals.popupViews} 回表示されたが、新規会員は 0 名`);
  }
  if (m.week.prevCv > 0) {
    const w = diff(m.week.cv, m.week.prevCv);
    if (w !== null && Math.abs(w) >= 20) out.push(`直近 7 日の CV 合計がその前の 7 日比 ${w > 0 ? '+' : ''}${w}%（${m.week.prevCv} → ${m.week.cv} 件）`);
  }
  return out;
}

/** 対象日 (日本時間) の集計をまとめて取る */
export async function collectMetrics(date: string, site: SiteKey): Promise<ReportMetrics> {
  const sameWeekdays = [7, 14, 21, 28].map((d) => addDays(date, -d));
  const [totals, ga, ...past] = await Promise.all([
    totalsFor(date, site),
    viewsFromGa4(date, site),
    ...sameWeekdays.map((d) => totalsFor(d, site)),
  ]);
  const [services, cv7, cvPrev7] = await Promise.all([
    serviceRows(date, ga),
    weekCv(date),
    weekCv(addDays(date, -7)),
  ]);
  const base: Omit<ReportMetrics, 'alerts'> = {
    date,
    weekday: WEEKDAY[new Date(`${date}T00:00:00Z`).getUTCDay()],
    site,
    totals,
    prevWeek: past[0],
    avg4w: average(past),
    week: { cv: cv7, prevCv: cvPrev7 },
    services,
    topPages: ga.topPages,
  };
  return { ...base, alerts: buildAlerts(base) };
}
