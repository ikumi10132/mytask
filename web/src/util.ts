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

/** クリップボードにコピーする。navigator.clipboard がない古い Safari (iOS 13.3 まで) は、隠した入力欄を選択してコピーする */
export async function copyToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '0';
  area.style.opacity = '0';
  document.body.appendChild(area);
  try {
    area.select();
    area.setSelectionRange(0, text.length); // iOS は select() だけでは全体が選ばれない
    if (!document.execCommand('copy')) throw new Error('コピーできませんでした');
  } finally {
    area.remove();
  }
}
