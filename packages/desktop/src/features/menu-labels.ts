import { app } from "electron";

let korean: boolean | undefined;

// Before the first window has loaded its settings, use the desktop locale.
function usesKorean(): boolean {
  return korean ?? /^ko(?:-|$)/i.test(app?.getLocale?.() ?? "");
}

export function setMenuLanguage(language: string): boolean {
  const before = usesKorean();
  korean = /^ko(?:-|$)/i.test(language);
  return before !== korean;
}

export function menuText(english: string, translated: string): string {
  return usesKorean() ? translated : english;
}

const roleLabels = {
  about: "Paseo 정보",
  services: "서비스",
  hide: "Paseo 가리기",
  hideOthers: "기타 가리기",
  unhide: "모두 보기",
  quit: "Paseo 종료",
  undo: "실행 취소",
  redo: "다시 실행",
  cut: "잘라내기",
  copy: "복사",
  paste: "붙여넣기",
  selectAll: "모두 선택",
  toggleDevTools: "개발자 도구 전환",
  togglefullscreen: "전체 화면 전환",
  minimize: "최소화",
  zoom: "확대/축소",
  front: "모두 앞으로 가져오기",
  close: "창 닫기",
} satisfies Partial<Record<NonNullable<Electron.MenuItemConstructorOptions["role"]>, string>>;

// Keep the native role so Electron still supplies the shortcut and the command.
export function menuRole(role: keyof typeof roleLabels): Electron.MenuItemConstructorOptions {
  return usesKorean() ? { role, label: roleLabels[role] } : { role };
}
