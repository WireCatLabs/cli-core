import type { SystemEvent } from "../store/store.js"

export interface NoticeText {
  title: string
  body: string
}

type Language = "en" | "ru"

/**
 * Refs and codes only: a notice may leave the computer by e-mail or a bot, so it never carries a title, a
 * name or an address. Each says what happened, to which tool and profile, why, and the command that puts it right.
 */
const TEXT: Record<
  Language,
  Record<string, (event: SystemEvent, line: (words: string, withProfile?: boolean) => string) => string>
> = {
  en: {
    "auth.expired": (event, line) =>
      `The service refused the sign-in${codeOf(event)}, so nothing syncs. Sign in again: \`${line("session start")}\``,
    "sync.failed": (event, line) =>
      `The sync stopped${codeOf(event)}. ` +
      (event.run ? `What happened: \`${line(`runs show ${event.run}`, false)}\`` : `Check: \`${line("doctor")}\``),
    "schedule.failed": (event, line) =>
      `A scheduled run failed${codeOf(event)}. What happened: \`${line(`schedule show ${scheduleOf(event)}`)}\``,
    "notification.failed": (event, line) =>
      `Notification ${event.data.notification} could not be sent${event.data.route ? ` by ${event.data.route}` : ""} after ` +
      `${event.data.attempts ?? "its"} tries${codeOf(event)}. Send it again: ` +
      `\`${line(`notifications retry ${event.data.notification}`, false)}\``,
  },
  ru: {
    "auth.expired": (event, line) =>
      `Сервис не принял вход${codeOf(event)}, синхронизация стоит. Войдите заново: \`${line("session start")}\``,
    "sync.failed": (event, line) =>
      `Синхронизация остановилась${codeOf(event)}. ` +
      (event.run ? `Что случилось: \`${line(`runs show ${event.run}`, false)}\`` : `Проверка: \`${line("doctor")}\``),
    "schedule.failed": (event, line) =>
      `Запуск по расписанию не удался${codeOf(event)}. Что случилось: ` +
      `\`${line(`schedule show ${scheduleOf(event)}`)}\``,
    "notification.failed": (event, line) =>
      `Уведомление ${event.data.notification} не дошло (${event.data.route ?? ""}) за ` +
      `${event.data.attempts ?? "все"} попыток${codeOf(event)}. Отправить снова: ` +
      `\`${line(`notifications retry ${event.data.notification}`, false)}\``,
  },
}

const TITLE: Record<Language, Record<string, string>> = {
  en: {
    "auth.expired": "sign-in expired",
    "sync.failed": "sync failed",
    "schedule.failed": "scheduled run failed",
    "notification.failed": "a notification was not delivered",
  },
  ru: {
    "auth.expired": "вход истёк",
    "sync.failed": "синхронизация не удалась",
    "schedule.failed": "запуск по расписанию не удался",
    "notification.failed": "уведомление не доставлено",
  },
}

const codeOf = (event: SystemEvent) => {
  const code = event.data.reason ?? event.data.code
  return code ? ` (${code})` : ""
}

const scheduleOf = (event: SystemEvent) =>
  String(event.data.schedule ?? event.subject?.replace(/^schedule:/, "") ?? "<name>")

/** The notice for `event`, in the owner's language; English when there is none in it. */
export const eventNotice = (event: SystemEvent, language: string): NoticeText => {
  const lang: Language = language === "ru" ? "ru" : "en"
  const who = [event.tool, event.profile].filter(Boolean).join(" ")
  // A command about the profile names it; one about the tool's own records does not.
  const line = (words: string, withProfile = true) =>
    [event.tool, withProfile ? event.profile : null, words].filter(Boolean).join(" ")
  const title = `${who}: ${TITLE[lang][event.type] ?? event.type}`
  const text = TEXT[lang][event.type]
  const body = text
    ? text(event, line)
    : lang === "ru"
      ? `Событие ${event.type}${codeOf(event)}. Подробно: \`${line(`system-events list type:${event.type}`, false)}\``
      : `Event ${event.type}${codeOf(event)}. Details: \`${line(`system-events list type:${event.type}`, false)}\``
  return {
    title,
    body: event.count > 1 ? `${body}${lang === "ru" ? ` · раз: ${event.count}` : ` · ${event.count} times`}` : body,
  }
}

/** A held batch for one route, sent as one message when quiet hours end or the hourly limit frees. */
export const batchNotice = (titles: readonly string[], language: string): NoticeText => {
  const shown = titles.slice(0, 10)
  const more = titles.length - shown.length
  const ru = language === "ru"
  return {
    title: ru ? `WireCat: уведомлений — ${titles.length}` : `WireCat: ${titles.length} notifications`,
    body: [...shown.map((one) => `• ${one}`), ...(more > 0 ? [ru ? `и ещё ${more}` : `and ${more} more`] : [])].join(
      "\n",
    ),
  }
}
