export { daysBetween, todayJst } from '../../api/src/logic';
import { todayJst } from '../../api/src/logic';

export const thisMonth = () => todayJst().slice(0, 7);

export function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export const monthLabel = (month: string) => `${Number(month.slice(0, 4))}年${Number(month.slice(5))}月`;

const WD = ['日', '月', '火', '水', '木', '金', '土'];
/** 2026-11-23 → 11/23 (月) */
export function dateLabel(date: string): string {
  const wd = WD[new Date(`${date}T00:00:00Z`).getUTCDay()];
  return `${Number(date.slice(5, 7))}/${Number(date.slice(8))} (${wd})`;
}

export const yen = (n: number) => `${n.toLocaleString('ja-JP')}円`;

/** ISO の日時 → <input type="datetime-local"> の値 (端末の時刻) */
export function toLocalInput(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** リマインドの表示: 11/23 (月) 18:00 */
export function remindLabel(iso: string): string {
  const d = new Date(iso);
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(d);
  const time = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit' }).format(d);
  return `${dateLabel(date)} ${time}`;
}
