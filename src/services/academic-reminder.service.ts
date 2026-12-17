import { prisma } from "../lib/prisma";
import { createNotifications } from "../modules/notification/notification.service";
import {
  findMatchingClassNotice,
  getDhakaDayBoundsUtc,
  normalizeWeekday,
  parseNoticeStartMinutes,
  parseTimeToMinutes,
} from "../modules/hub/class-routine.domain";
import {
  formatYmdParts,
  normalizeLegacyTermExamType,
  normalizeTermExamDateYmd,
  normalizeTermExamTime,
} from "../modules/hub/exam-schedule.domain";

const TIME_ZONE = "Asia/Dhaka";
const MINUTE_MS = 60_000;
const CLASS_REMINDER_MIN_LEAD_MINUTES = 10;
const CLASS_REMINDER_MAX_LEAD_MINUTES = 16;
export const EXAM_REMINDER_WINDOW_START_HOUR = 8;
export const EXAM_REMINDER_WINDOW_END_HOUR = 22;
export const EVENT_REMINDER_MIN_LEAD_MINUTES = 15;
export const EVENT_REMINDER_MAX_LEAD_MINUTES = 75;
export const EVENT_REMINDER_MAX_RECIPIENTS = 5_000;
export const MAX_TRACKED_EVENT_REMINDERS = 20_000;
export const MAX_TRACKED_CLASS_REMINDERS = 5_000;

const DHAKA_TIME_12H_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE,
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

const DHAKA_PARTS_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  weekday: "long",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const partsAt = (date: Date) =>
  Object.fromEntries(
    DHAKA_PARTS_FORMATTER.formatToParts(date).map(({ type, value }) => [
      type,
      value,
    ]),
  );

const safeArray = (
  value: unknown,
  context?: { hubId?: string; field?: string },
): Record<string, unknown>[] => {
  let parsed = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch (error: unknown) {
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "academic_reminders.invalid_json_array",
          hubId: context?.hubId,
          field: context?.field,
          errorType: error instanceof Error ? error.name : "UnknownError",
        }),
      );
      return [];
    }
  }
  return Array.isArray(parsed)
    ? parsed.filter(
        (item): item is Record<string, unknown> =>
          !!item && typeof item === "object",
      )
    : [];
};

export interface ReminderClassNoticeRecord {
  type: string;
  targetDay: string;
  targetStartTime?: string | null;
  newRoom?: string | null;
  newTime?: string | null;
}

export interface ReminderHubRecord {
  id: string;
  courseCode: string;
  courseName: string;
  weeklyClassSchedule: unknown;
  termExams?: unknown;
  classNotices?: ReminderClassNoticeRecord[];
}

export interface PendingHubReminder {
  hubId: string;
  recipientScope?: "ALL" | "STUDENTS_ONLY";
  payload: Parameters<typeof createNotifications>[1];
}

export const buildUpcomingClassReminders = (
  hubs: ReminderHubRecord[],
  now: Date = new Date(),
): PendingHubReminder[] => {
  const nowParts = partsAt(now);
  const todayWeekday = normalizeWeekday(nowParts.weekday);
  if (!todayWeekday) return [];

  const nowMinutes = Number(nowParts.hour) * 60 + Number(nowParts.minute);
  if (Number.isNaN(nowMinutes)) return [];

  const todayKey = `${nowParts.year}-${nowParts.month}-${nowParts.day}`;
  const pending: PendingHubReminder[] = [];

  for (const hub of hubs) {
    const todayNotices = Array.isArray(hub.classNotices) ? hub.classNotices : [];

    for (const session of safeArray(hub.weeklyClassSchedule, {
      hubId: hub.id,
      field: "weeklyClassSchedule",
    })) {
      const sessionDay = normalizeWeekday(session.day);
      if (sessionDay !== todayWeekday) continue;

      const notice = findMatchingClassNotice(
        todayNotices,
        sessionDay,
        typeof session.startTime === "string" ? session.startTime : null,
      );
      if (notice?.type === "CANCELLED") continue;

      const effectiveStartMin =
        notice?.type === "TIME_CHANGE"
          ? (parseNoticeStartMinutes(notice.newTime) ??
            parseTimeToMinutes(session.startTime))
          : parseTimeToMinutes(session.startTime);

      if (effectiveStartMin === null) continue;
      const minutesUntilStart = effectiveStartMin - nowMinutes;
      if (
        minutesUntilStart < CLASS_REMINDER_MIN_LEAD_MINUTES ||
        minutesUntilStart > CLASS_REMINDER_MAX_LEAD_MINUTES
      ) {
        continue;
      }

      const locationLabel =
        notice?.type === "ONLINE_CLASS"
          ? " · Online Class"
          : notice?.type === "ROOM_CHANGE" && notice.newRoom?.trim()
            ? ` · Room ${notice.newRoom.trim()}`
            : typeof session.room === "string" && session.room.trim()
              ? ` · ${session.room.trim()}`
              : "";

      pending.push({
        hubId: hub.id,
        payload: {
          type: "CLASS_REMINDER",
          title: "Class starting soon",
          body: `${hub.courseCode} · ${hub.courseName}${locationLabel} starts in ~${minutesUntilStart} minutes.`,
          route: "/(tabs)/my-schedule",
          dedupeKey: `class-reminder:${hub.id}:${todayKey}:${effectiveStartMin}`,
        },
      });
    }
  }

  return pending;
};

const addRecipient = (
  map: Map<string, Set<string>>,
  hubId: string,
  userId: string,
) => {
  let set = map.get(hubId);
  if (!set) {
    set = new Set<string>();
    map.set(hubId, set);
  }
  set.add(userId);
};

export const buildUpcomingExamReminders = (
  hubs: ReminderHubRecord[],
  now: Date = new Date(),
): PendingHubReminder[] => {
  const nowParts = partsAt(now);
  const hour = Number(nowParts.hour);
  const year = Number(nowParts.year);
  const month = Number(nowParts.month);
  const day = Number(nowParts.day);
  if (
    Number.isNaN(hour) ||
    Number.isNaN(year) ||
    Number.isNaN(month) ||
    Number.isNaN(day) ||
    hour < EXAM_REMINDER_WINDOW_START_HOUR ||
    hour >= EXAM_REMINDER_WINDOW_END_HOUR
  ) {
    return [];
  }

  const tomorrowProbe = new Date(Date.UTC(year, month - 1, day + 1));
  const tomorrowKey = formatYmdParts(
    tomorrowProbe.getUTCFullYear(),
    tomorrowProbe.getUTCMonth() + 1,
    tomorrowProbe.getUTCDate(),
  );
  const pending: PendingHubReminder[] = [];

  for (const hub of hubs) {
    for (const exam of safeArray(hub.termExams, {
      hubId: hub.id,
      field: "termExams",
    })) {
      const examDay = normalizeTermExamDateYmd(exam.date);
      const examType = normalizeLegacyTermExamType(exam.type);
      if (!examDay || !examType || examDay !== tomorrowKey) continue;

      const examTime = normalizeTermExamTime(exam.time);
      const examRoom =
        typeof exam.room === "string" && exam.room.trim()
          ? exam.room.trim()
          : undefined;

      pending.push({
        hubId: hub.id,
        recipientScope: "STUDENTS_ONLY",
        payload: {
          type: "EXAM_REMINDER",
          title: `Exam tomorrow (${hub.courseCode})`,
          body: `${examType} for ${hub.courseCode} · ${hub.courseName} is scheduled for tomorrow${examTime ? ` at ${examTime}` : ""}${examRoom ? ` (${examRoom})` : ""}.`,
          route: "/(tabs)/exams",
          dedupeKey: `exam-reminder:${hub.id}:${examDay}:${examType.toLowerCase()}`,
        },
      });
    }
  }

  return pending;
};

export const computeEventReminderWindow = (
  now: Date = new Date(),
): { start: Date; end: Date } => ({
  start: new Date(now.getTime() + EVENT_REMINDER_MIN_LEAD_MINUTES * MINUTE_MS),
  end: new Date(now.getTime() + EVENT_REMINDER_MAX_LEAD_MINUTES * MINUTE_MS),
});

export const formatEventReminderBody = (
  title: string,
  eventDate: Date,
): string => `${title} starts at ${DHAKA_TIME_12H_FORMATTER.format(eventDate)}.`;

const dispatchedEventReminderRecipients = new Map<string, number>();

const eventReminderRecipientKey = (eventId: string, userId: string): string =>
  `${eventId}:${userId}`;

const pruneExpiredEventReminders = (now: Date): void => {
  const nowMs = now.getTime();
  for (const [key, eventDateMs] of dispatchedEventReminderRecipients.entries()) {
    if (eventDateMs < nowMs) {
      dispatchedEventReminderRecipients.delete(key);
    }
  }
};

const hasEventReminderKey = (eventId: string, userId: string): boolean =>
  dispatchedEventReminderRecipients.has(
    eventReminderRecipientKey(eventId, userId),
  );

const recordEventReminderKey = (
  eventId: string,
  userId: string,
  eventDateMs: number,
): void => {
  const key = eventReminderRecipientKey(eventId, userId);
  if (
    !dispatchedEventReminderRecipients.has(key) &&
    dispatchedEventReminderRecipients.size >= MAX_TRACKED_EVENT_REMINDERS
  ) {
    const oldestKey = dispatchedEventReminderRecipients.keys().next().value;
    if (oldestKey) {
      dispatchedEventReminderRecipients.delete(oldestKey);
    }
  }
  dispatchedEventReminderRecipients.set(key, eventDateMs);
};

export const isEventReminderDispatched = (
  eventId: string,
  userId: string,
  now: Date = new Date(),
): boolean => {
  pruneExpiredEventReminders(now);
  return hasEventReminderKey(eventId, userId);
};

export const markEventReminderDispatched = (
  eventId: string,
  userId: string,
  eventDate: Date,
  now: Date = new Date(),
): void => {
  pruneExpiredEventReminders(now);
  if (eventDate.getTime() >= now.getTime()) {
    recordEventReminderKey(eventId, userId, eventDate.getTime());
  }
};

export const resetDispatchedEventReminderCache = (): void => {
  dispatchedEventReminderRecipients.clear();
};

const dispatchEventReminders = async (now: Date) => {
  const startedAt = Date.now();
  pruneExpiredEventReminders(now);
  const { start, end } = computeEventReminderWindow(now);

  const upcomingEvents = await prisma.campusEvent.findMany({
    where: { eventDate: { gte: start, lt: end } },
    orderBy: [{ eventDate: "asc" }, { id: "asc" }],
    take: 200,
    select: {
      id: true,
      title: true,
      eventDate: true,
      interested: {
        where: {
          user: {
            isRestricted: false,
            emailVerified: true,
          },
        },
        orderBy: { id: "asc" },
        take: EVENT_REMINDER_MAX_RECIPIENTS,
        select: { userId: true },
      },
    },
  });

  if (upcomingEvents.length === 0) return;

  if (upcomingEvents.length === 200) {
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "academic_reminders.events_capped",
        cap: 200,
      }),
    );
  }

  let eventsQueued = 0;
  let recipientsQueued = 0;

  for (const event of upcomingEvents) {
    if (event.interested.length === EVENT_REMINDER_MAX_RECIPIENTS) {
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "academic_reminders.event_recipients_capped",
          eventId: event.id,
          cap: EVENT_REMINDER_MAX_RECIPIENTS,
        }),
      );
    }
    const pendingUserIds = event.interested
      .map(({ userId }) => userId)
      .filter((userId) => !hasEventReminderKey(event.id, userId));
    if (pendingUserIds.length === 0) continue;

    const persisted = await createNotifications(pendingUserIds, {
      type: "CAMPUS_EVENT_REMINDER",
      title: "Campus event starting soon",
      body: formatEventReminderBody(event.title, event.eventDate),
      route: `/(tabs)/events?eventId=${event.id}`,
      dedupeKey: `campus-event-reminder:${event.id}`,
    });

    if (persisted) {
      const eventDateMs = event.eventDate.getTime();
      eventsQueued += 1;
      recipientsQueued += pendingUserIds.length;
      if (eventDateMs >= now.getTime()) {
        for (const userId of pendingUserIds) {
          recordEventReminderKey(event.id, userId, eventDateMs);
        }
      }
    }
  }

  console.info(
    JSON.stringify({
      level: "info",
      event: "academic_reminders.event_pass_completed",
      eventsScanned: upcomingEvents.length,
      eventsQueued,
      recipientsQueued,
      durationMs: Date.now() - startedAt,
    }),
  );
};

let dispatchedHubDayKey: string | null = null;
const dispatchedExamReminderKeys = new Set<string>();
const dispatchedClassReminderKeys = new Set<string>();

function syncHubReminderCacheDay(now: Date): string {
  const parts = partsAt(now);
  const todayKey = `${parts.year}-${parts.month}-${parts.day}`;
  if (dispatchedHubDayKey !== todayKey) {
    dispatchedHubDayKey = todayKey;
    dispatchedExamReminderKeys.clear();
    dispatchedClassReminderKeys.clear();
  }
  return todayKey;
}

export const filterUndispatchedExamReminders = (
  reminders: PendingHubReminder[],
  now: Date = new Date(),
): PendingHubReminder[] => {
  syncHubReminderCacheDay(now);
  return reminders.filter(
    (r) => !dispatchedExamReminderKeys.has(r.payload.dedupeKey),
  );
};

export const markExamReminderDispatched = (
  dedupeKey: string,
  now: Date = new Date(),
): void => {
  syncHubReminderCacheDay(now);
  dispatchedExamReminderKeys.add(dedupeKey);
};

export const resetDispatchedExamReminderCache = (): void => {
  dispatchedHubDayKey = null;
  dispatchedExamReminderKeys.clear();
};

export const filterUndispatchedClassReminders = (
  reminders: PendingHubReminder[],
  now: Date = new Date(),
): PendingHubReminder[] => {
  syncHubReminderCacheDay(now);
  return reminders.filter(
    (r) => !dispatchedClassReminderKeys.has(r.payload.dedupeKey),
  );
};

export const markClassReminderDispatched = (
  dedupeKey: string,
  now: Date = new Date(),
): void => {
  syncHubReminderCacheDay(now);
  if (
    !dispatchedClassReminderKeys.has(dedupeKey) &&
    dispatchedClassReminderKeys.size >= MAX_TRACKED_CLASS_REMINDERS
  ) {
    const oldestKey = dispatchedClassReminderKeys.keys().next().value;
    if (oldestKey) {
      dispatchedClassReminderKeys.delete(oldestKey);
    }
  }
  dispatchedClassReminderKeys.add(dedupeKey);
};

export const resetDispatchedClassReminderCache = (): void => {
  dispatchedHubDayKey = null;
  dispatchedClassReminderKeys.clear();
};

const dispatchHubReminders = async (now: Date) => {
  const startedAt = Date.now();
  const dhakaToday = getDhakaDayBoundsUtc(now);
  const hubs = await prisma.courseHub.findMany({
    where: { isArchived: false },
    orderBy: { id: "asc" },
    take: 500,
    select: {
      id: true,
      courseCode: true,
      courseName: true,
      weeklyClassSchedule: true,
      termExams: true,
      ...(dhakaToday
        ? {
            classNotices: {
              where: {
                isActive: true,
                effectiveDate: {
                  gte: dhakaToday.startUtc,
                  lte: dhakaToday.endUtc,
                },
              },
              orderBy: { createdAt: "desc" as const },
              take: 10,
              select: {
                type: true,
                targetDay: true,
                targetStartTime: true,
                newRoom: true,
                newTime: true,
              },
            },
          }
        : {}),
    },
  });

  if (hubs.length === 500) {
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "academic_reminders.hubs_capped",
        cap: 500,
      }),
    );
  }

  const pendingClassReminders = filterUndispatchedClassReminders(
    buildUpcomingClassReminders(hubs, now),
    now,
  );
  const pendingExamReminders = filterUndispatchedExamReminders(
    buildUpcomingExamReminders(hubs, now),
    now,
  );
  const pendingReminders = [
    ...pendingClassReminders,
    ...pendingExamReminders,
  ];
  if (pendingReminders.length === 0) return;

  const matchedHubIds = [...new Set(pendingReminders.map((r) => r.hubId))];
  const members = await prisma.hubMember.findMany({
    where: {
      hubId: { in: matchedHubIds },
      isActive: true,
      user: {
        isRestricted: false,
        emailVerified: true,
      },
    },
    orderBy: { id: "asc" },
    take: 5000,
    select: { hubId: true, userId: true, role: true },
  });

  if (members.length === 5000) {
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "academic_reminders.hub_members_capped",
        cap: 5000,
      }),
    );
  }

  const allRecipientsByHub = new Map<string, Set<string>>();
  const studentRecipientsByHub = new Map<string, Set<string>>();
  for (const { hubId, userId, role } of members) {
    addRecipient(allRecipientsByHub, hubId, userId);
    if (role !== "TEACHER") {
      addRecipient(studentRecipientsByHub, hubId, userId);
    }
  }

  for (const reminder of pendingReminders) {
    const map =
      reminder.recipientScope === "STUDENTS_ONLY"
        ? studentRecipientsByHub
        : allRecipientsByHub;
    const recipients = map.get(reminder.hubId);
    if (!recipients?.size) continue;
    const persisted = await createNotifications([...recipients], reminder.payload);
    if (persisted) {
      if (reminder.payload.type === "EXAM_REMINDER") {
        markExamReminderDispatched(reminder.payload.dedupeKey, now);
      } else if (reminder.payload.type === "CLASS_REMINDER") {
        markClassReminderDispatched(reminder.payload.dedupeKey, now);
      }
    }
  }

  console.info(
    JSON.stringify({
      level: "info",
      event: "academic_reminders.hub_pass_completed",
      hubsScanned: hubs.length,
      remindersQueued: pendingReminders.length,
      examReminders: pendingExamReminders.length,
      durationMs: Date.now() - startedAt,
    }),
  );
};

export const runAcademicReminderPass = async (now = new Date()) => {
  try {
    await dispatchEventReminders(now);
  } catch (error) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "academic_reminders.event_pass_failed",
        errorType: error instanceof Error ? error.name : "UnknownError",
      }),
    );
  }

  try {
    await dispatchHubReminders(now);
  } catch (error) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "academic_reminders.hub_pass_failed",
        errorType: error instanceof Error ? error.name : "UnknownError",
      }),
    );
  }
};

let reminderPassInFlight = false;

export const runAcademicReminderPassLocked = async (
  now = new Date(),
): Promise<{ ran: boolean; skipped: boolean }> => {
  if (reminderPassInFlight) {
    return { ran: false, skipped: true };
  }
  reminderPassInFlight = true;
  try {
    await runAcademicReminderPass(now);
    return { ran: true, skipped: false };
  } finally {
    reminderPassInFlight = false;
  }
};

export const startAcademicReminderScheduler = (): (() => void) => {
  const run = async () => {
    try {
      await runAcademicReminderPassLocked();
    } catch (error) {
      console.error(
        JSON.stringify({
          level: "error",
          event: "academic_reminders.failed",
          errorType: error instanceof Error ? error.name : "UnknownError",
        }),
      );
    }
  };
  void run();
  const timer = setInterval(() => void run(), MINUTE_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
};
