import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

process.env.DATABASE_URL ??= "postgresql://user:pass@localhost:5432/testdb";
process.env.DIRECT_URL ??= "postgresql://user:pass@localhost:5432/testdb";
process.env.BETTER_AUTH_SECRET ??= "test-secret-minimum-32-characters-long";
process.env.BETTER_AUTH_URL ??= "http://localhost:5000";
process.env.FRONTEND_URL ??= "http://localhost:8081";
process.env.BREVO_API_KEY ??= "test-brevo-key";
process.env.EMAIL_FROM ??= "no-reply@example.com";
process.env.NODE_ENV ??= "test";

import {
  hubMembersParamSchema,
  memberRouteParamsSchema,
  updateMemberRoleSchema,
} from "../src/modules/hub/members/members.schema";
import {
  assertCanModifyMemberRole,
  assertCanRemoveOtherMember,
  redactMemberPhoneNumbersForViewer,
  resolveEffectiveMemberRole,
} from "../src/modules/hub/members/members.domain";
import { MAX_HUB_MEMBERS_LIST } from "../src/modules/hub/members/members.repository";
import { memberWriteLimiter } from "../src/modules/hub/members/members.routes";

const VALID_HUB_ID = "11111111-1111-4111-8111-111111111111";
const VALID_MEMBER_ID = "22222222-2222-4222-8222-222222222222";

function readApiFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), "utf8");
}

test("API-16: member schemas strictly validate UUID params and role enums", () => {
  assert.equal(
    hubMembersParamSchema.safeParse({ params: { id: VALID_HUB_ID } }).success,
    true,
  );
  assert.equal(
    hubMembersParamSchema.safeParse({ params: { id: "not-a-uuid" } }).success,
    false,
  );

  assert.equal(
    memberRouteParamsSchema.safeParse({
      params: { id: VALID_HUB_ID, memberId: VALID_MEMBER_ID },
    }).success,
    true,
  );
  assert.equal(
    memberRouteParamsSchema.safeParse({
      params: { id: VALID_HUB_ID, memberId: "invalid-id" },
    }).success,
    false,
  );

  for (const role of ["TEACHER", "CR", "STUDENT"] as const) {
    assert.equal(
      updateMemberRoleSchema.safeParse({
        params: { id: VALID_HUB_ID, memberId: VALID_MEMBER_ID },
        body: { role },
      }).success,
      true,
    );
  }
  assert.equal(
    updateMemberRoleSchema.safeParse({
      params: { id: VALID_HUB_ID, memberId: VALID_MEMBER_ID },
      body: { role: "CO_TEACHER" },
    }).success,
    false,
  );
});

test("API-8: memberWriteLimiter isolates per-user quotas behind shared campus NAT IP", async () => {
  const makeReq = (userId: string) =>
    ({
      ip: "203.0.113.20",
      user: { id: userId },
      headers: {},
      app: { get: () => false },
    }) as any;

  const keyGen = (
    memberWriteLimiter as unknown as {
      options?: { keyGenerator?: (req: any) => string };
    }
  ).options?.keyGenerator;

  if (typeof keyGen === "function") {
    assert.notEqual(keyGen(makeReq("user-a")), keyGen(makeReq("user-b")));
  }

  let blockedStatus = 0;
  for (let i = 0; i < 31; i += 1) {
    await new Promise<void>((resolve) => {
      const res = {
        setHeader: () => res,
        status: (code: number) => {
          blockedStatus = code;
          return res;
        },
        json: () => {
          resolve();
          return res;
        },
      } as any;
      (memberWriteLimiter as any)(
        makeReq("nat-member-user-1"),
        res,
        () => resolve(),
      );
    });
  }
  assert.equal(blockedStatus, 429);

  let otherUserAllowed = false;
  await new Promise<void>((resolve) => {
    const res = {
      setHeader: () => res,
      status: () => res,
      json: () => {
        resolve();
        return res;
      },
    } as any;
    (memberWriteLimiter as any)(makeReq("nat-member-user-2"), res, () => {
      otherUserAllowed = true;
      resolve();
    });
  });
  assert.equal(otherUserAllowed, true);
});

test("Sub-cycle 2 backend source & authorization guards hold across routes, service, and repository", () => {
  assert.equal(MAX_HUB_MEMBERS_LIST, 300);

  const routesSrc = readApiFile("src/modules/hub/members/members.routes.ts");
  assert.match(routesSrc, /validateRequest\(hubMembersParamSchema\)/);
  assert.match(routesSrc, /memberWriteLimiter/);
  assert.equal(/router\.patch\(\s*["']\/:id\/members\/:memberId["']/.test(routesSrc), false);

  const serviceSrc = readApiFile("src/modules/hub/members/members.service.ts");
  assert.match(serviceSrc, /verifyHubRole/);
  assert.match(serviceSrc, /deactivateMember/);
  assert.match(serviceSrc, /leaveHubMemberAtomic/);
  assert.equal(/\bverifyMembershipRole\b/.test(serviceSrc), false);
  assert.equal(/\bas any\b/.test(serviceSrc), false);
  assert.equal(/\breturn await\b/.test(serviceSrc), false);

  const repoSrc = readApiFile("src/modules/hub/members/members.repository.ts");
  assert.match(repoSrc, /export const MAX_HUB_MEMBERS_LIST = 300;/);
  assert.match(repoSrc, /verifyActiveManagerLocked/);
  assert.match(repoSrc, /assertActiveHubLocked/);
  assert.match(repoSrc, /isActive:\s*true/);
  assert.match(repoSrc, /isActive:\s*false/);
  assert.match(repoSrc, /FOR UPDATE/);
  assert.equal(/\bfindMemberById\b/.test(repoSrc), false);
  assert.equal(/\bfindActiveMemberByHubAndId\b/.test(repoSrc), false);
  assert.equal(/\breturn await\b/.test(repoSrc), false);

  const ctrlSrc = readApiFile("src/modules/hub/members/members.controller.ts");
  assert.match(ctrlSrc, /private, no-store/);
});

test("Batch 6 members hardening: student phone redaction, shared lock, inside-tx role checks, and scoped leave", () => {
  const sampleMembers = [
    {
      userId: "t1",
      role: "TEACHER",
      user: { id: "t1", role: "TEACHER", phoneNumber: "01711111111" },
    },
    {
      userId: "s1",
      role: "STUDENT",
      user: { id: "s1", role: "STUDENT", phoneNumber: "01822222222" },
    },
    {
      userId: "s2",
      role: "CR",
      user: { id: "s2", role: "STUDENT", phoneNumber: "01933333333" },
    },
  ];

  // Student sees teacher and self phone, classmate phone is redacted without mutating cache
  const studentView = redactMemberPhoneNumbersForViewer(sampleMembers, "STUDENT", "s1");
  assert.equal(studentView[0].user?.phoneNumber, "01711111111");
  assert.equal(studentView[1].user?.phoneNumber, "01822222222");
  assert.equal(studentView[2].user?.phoneNumber, null);
  assert.equal(sampleMembers[2].user?.phoneNumber, "01933333333");

  // Teacher, CR, and Admin retain full contact list
  for (const privilegedRole of ["TEACHER", "CR", "ADMIN"] as const) {
    const view = redactMemberPhoneNumbersForViewer(sampleMembers, privilegedRole, "viewer-1");
    assert.equal(view[1].user?.phoneNumber, "01822222222");
    assert.equal(view[2].user?.phoneNumber, "01933333333");
  }

  const repoSrc = readApiFile("src/modules/hub/members/members.repository.ts");
  assert.match(repoSrc, /assertActiveHubLocked\(\s*tx,\s*hubId/);
  assert.ok(repoSrc.includes("tx.hubMember.deleteMany({"));
  assert.ok(repoSrc.includes("where: { id: memberId, hubId, userId: requesterUserId, isActive: true }"));
  assert.match(repoSrc, /tx\.hubMember\.findUniqueOrThrow\(\{[\s\S]*select:\s*\{/);

  const membersServiceSrc = readApiFile("src/modules/hub/members/members.service.ts");
  assert.ok(membersServiceSrc.includes("redactMemberPhoneNumbersForViewer("));

  const hubServiceSrc = readApiFile("src/modules/hub/hub.service.ts");
  assert.ok(hubServiceSrc.includes("redactMemberPhoneNumbersForViewer("));

  const hubRepoSrc = readApiFile("src/modules/hub/hub.repository.ts");
  assert.match(hubRepoSrc, /googleDriveEmail:\s*true/);
  assert.match(repoSrc, /hubMemberUserSelect/);
});

test("Google Drive email privacy redaction: self, TEACHER, CR, ADMIN see connected Drive email; peer students get null; disconnected gets null", () => {
  const sampleMembers = [
    {
      userId: "t1",
      role: "TEACHER",
      user: {
        id: "t1",
        role: "TEACHER",
        phoneNumber: "01711111111",
        googleDriveConnected: true,
        googleDriveEmail: "prof.personal@gmail.com",
      },
    },
    {
      userId: "s1",
      role: "STUDENT",
      user: {
        id: "s1",
        role: "STUDENT",
        phoneNumber: "01822222222",
        googleDriveConnected: true,
        googleDriveEmail: "s1.drive@gmail.com",
      },
    },
    {
      userId: "s2",
      role: "STUDENT",
      user: {
        id: "s2",
        role: "STUDENT",
        phoneNumber: "01933333333",
        googleDriveConnected: false,
        googleDriveEmail: "stale@gmail.com",
      },
    },
  ];

  // Student sees own Drive email, classmates and teacher Drive emails are redacted, connection flags remain
  const studentView = redactMemberPhoneNumbersForViewer(sampleMembers, "STUDENT", "s1");
  assert.equal(studentView[0].user?.googleDriveConnected, true);
  assert.equal(studentView[0].user?.googleDriveEmail, null);
  assert.equal(studentView[1].user?.googleDriveConnected, true);
  assert.equal(studentView[1].user?.googleDriveEmail, "s1.drive@gmail.com");
  assert.equal(studentView[2].user?.googleDriveConnected, false);
  assert.equal(studentView[2].user?.googleDriveEmail, null);

  // Cached source objects must not be mutated
  assert.equal(sampleMembers[0].user?.googleDriveEmail, "prof.personal@gmail.com");
  assert.equal(sampleMembers[2].user?.googleDriveEmail, "stale@gmail.com");

  // Teacher, CR, and Admin see connected Drive emails, and null when disconnected
  for (const privilegedRole of ["TEACHER", "CR", "ADMIN"] as const) {
    const view = redactMemberPhoneNumbersForViewer(sampleMembers, privilegedRole, "viewer-1");
    assert.equal(view[0].user?.googleDriveEmail, "prof.personal@gmail.com");
    assert.equal(view[1].user?.googleDriveEmail, "s1.drive@gmail.com");
    assert.equal(view[2].user?.googleDriveEmail, null);
  }
});

test("Sub-cycle 3 transactional domain helpers enforce effective roles and RBAC boundaries", () => {
  assert.equal(resolveEffectiveMemberRole("STUDENT", "TEACHER", false), "TEACHER");
  assert.equal(resolveEffectiveMemberRole("STUDENT", "STUDENT", true), "CR");
  assert.equal(resolveEffectiveMemberRole("STUDENT", "STUDENT", false), "STUDENT");
  assert.equal(resolveEffectiveMemberRole("CR", "STUDENT", false), "CR");

  assert.throws(
    () =>
      assertCanModifyMemberRole({
        requesterUserId: "u1",
        requesterRole: "TEACHER",
        targetUserId: "u1",
        targetHubRole: "TEACHER",
        targetUserRole: "TEACHER",
        newRole: "CR",
      }),
    /cannot change your own role/i,
  );
  assert.throws(
    () =>
      assertCanModifyMemberRole({
        requesterUserId: "u1",
        requesterRole: "TEACHER",
        targetUserId: "s1",
        targetHubRole: "STUDENT",
        targetUserRole: "STUDENT",
        newRole: "TEACHER",
      }),
    /Teacher account/,
  );
  assert.throws(
    () =>
      assertCanModifyMemberRole({
        requesterUserId: "c1",
        requesterRole: "CR",
        targetUserId: "c2",
        targetHubRole: "CR",
        targetUserRole: "STUDENT",
        newRole: "STUDENT",
      }),
    /another Class Representative/,
  );
  assert.doesNotThrow(() =>
    assertCanModifyMemberRole({
      requesterUserId: "t1",
      requesterRole: "TEACHER",
      targetUserId: "s1",
      targetHubRole: "STUDENT",
      targetUserRole: "STUDENT",
      newRole: "CR",
    }),
  );

  assert.throws(
    () =>
      assertCanRemoveOtherMember({
        requesterRole: "TEACHER",
        targetHubRole: "TEACHER",
        targetUserRole: "TEACHER",
      }),
    /instructors cannot be removed/i,
  );
  assert.throws(
    () =>
      assertCanRemoveOtherMember({
        requesterRole: "CR",
        targetHubRole: "CR",
        targetUserRole: "STUDENT",
      }),
    /another Class Representative/,
  );
  assert.doesNotThrow(() =>
    assertCanRemoveOtherMember({
      requesterRole: "CR",
      targetHubRole: "STUDENT",
      targetUserRole: "STUDENT",
    }),
  );
});
