import { AppError } from "../../../utils/AppError";
import { HubRole } from "../../../constants/enums";
import { appCache } from "../../../lib/cache";
import {
  invalidateHubCaches,
  verifyHubRole,
} from "../hub.service";
import * as hubRepo from "../hub.repository";
import { redactMemberPhoneNumbersForViewer } from "./members.domain";
import * as membersRepo from "./members.repository";

export const getHubMembersService = async (userId: string, hubId: string) => {
  const access = await verifyHubRole(userId, hubId, [
    "TEACHER",
    "CR",
    "STUDENT",
    "ADMIN",
  ]);
  if (access.role === "ADMIN") {
    const existingHub = await hubRepo.findHubStatusById(hubId);
    if (!existingHub) {
      throw new AppError("Course Hub not found.", 404);
    }
  }

  const cacheKey = `hub:${hubId}:members`;
  const members = await appCache.getOrSet(
    cacheKey,
    () => membersRepo.findMembersByHubId(hubId),
    60,
  );
  return redactMemberPhoneNumbersForViewer(members, access.role, userId);
};

export const updateMemberRoleService = async (
  requesterUserId: string,
  hubId: string,
  memberId: string,
  newRole: HubRole,
) => {
  await verifyHubRole(requesterUserId, hubId, ["TEACHER", "CR"]);

  const updated = await membersRepo.updateMemberRoleAtomic(
    hubId,
    memberId,
    newRole,
    requesterUserId,
  );
  invalidateHubCaches(hubId);
  return updated;
};

export const removeMemberService = async (
  requesterUserId: string,
  hubId: string,
  memberId: string,
) => {
  const requester = await verifyHubRole(requesterUserId, hubId, [
    "TEACHER",
    "CR",
    "STUDENT",
  ]);

  const isSelf = requester.memberId === memberId;

  if (isSelf) {
    await membersRepo.leaveHubMemberAtomic(hubId, memberId, requesterUserId);
    invalidateHubCaches(hubId);
    return;
  }

  if (requester.role !== "TEACHER" && requester.role !== "CR") {
    throw new AppError(
      "Access denied: You do not have permission to remove other members.",
      403,
    );
  }

  await membersRepo.deactivateMemberAtomic(hubId, memberId, requesterUserId);
  invalidateHubCaches(hubId);
};
