import {
  canManageBloodPost,
  evaluateBloodProfileCompleteness,
  formatBloodGroupSymbol,
  maskPhoneNumber,
  normalizeBloodUrgency,
} from "../blood.domain";
import {
  bloodPostIdParamSchema,
  createBloodPostSchema,
  createBloodReportSchema,
  getBloodFeedQuerySchema,
  respondBloodPostSchema,
} from "../blood.schema";

const VALID_UUID = "11111111-1111-4111-8111-111111111111";

function assert(condition: boolean, message: string) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertEquals(actual: unknown, expected: unknown, message: string) {
  if (actual !== expected) {
    throw new Error(
      `Assertion failed: ${message}. Expected: ${String(expected)}, but got: ${String(actual)}`,
    );
  }
}

async function runBloodTests() {
  console.log("Running Campus Blood Module Validation & Authorization Unit Tests...\n");

  // 1. Valid Blood Request Payload
  console.log("  [1/15] Testing valid Create Blood Post schema parsing...");
  const validPayload = {
    patientName: "Rahim   Uddin",
    patientCondition: "Dengue emergency platelet drop",
    bloodGroup: "O_POSITIVE",
    bagsNeeded: 2,
    location: "Enam Medical College Hospital, Savar",
    urgency: "high",
    contactPhone: "01712345678",
  };
  const parsed = createBloodPostSchema.safeParse({ body: validPayload });
  assert(parsed.success, "Valid payload should pass schema parsing");
  if (parsed.success) {
    assertEquals(parsed.data.body.patientName, "Rahim Uddin", "Patient name whitespace collapsed");
    assertEquals(parsed.data.body.bloodGroup, "O_POSITIVE", "Blood group matches");
    assertEquals(parsed.data.body.bagsNeeded, 2, "Bags needed matches");
    assertEquals(parsed.data.body.urgency, "High", "Urgency normalized to canonical High");
    assertEquals(parsed.data.body.contactPhone, "+8801712345678", "Phone normalized to +880");
  }

  // 2. Default bagsNeeded
  console.log("  [2/15] Testing default bagsNeeded = 1 if omitted...");
  const noBagsPayload = {
    patientName: "Karim Khan",
    patientCondition: "Surgery",
    bloodGroup: "B_NEGATIVE",
    location: "Square Hospital",
    urgency: "Medium",
    contactPhone: "+8801811223344",
  };
  const parsedNoBags = createBloodPostSchema.safeParse({ body: noBagsPayload });
  assert(parsedNoBags.success, "Payload without bagsNeeded should pass");
  if (parsedNoBags.success) {
    assertEquals(parsedNoBags.data.body.bagsNeeded, 1, "Default bagsNeeded must be 1");
  }

  // 3. Invalid Blood Group & Invalid Urgency
  console.log("  [3/15] Testing rejection of invalid blood group and urgency...");
  const parsedInvalidGroup = createBloodPostSchema.safeParse({
    body: { ...validPayload, bloodGroup: "Z_POSITIVE" },
  });
  assert(!parsedInvalidGroup.success, "Invalid blood group must be rejected");
  const parsedInvalidUrgency = createBloodPostSchema.safeParse({
    body: { ...validPayload, urgency: "SUPER_CRITICAL" },
  });
  assert(!parsedInvalidUrgency.success, "Non-canonical urgency must be rejected");

  // 4. Missing required patient name or location
  console.log("  [4/15] Testing rejection of missing required fields...");
  const parsedMissing = createBloodPostSchema.safeParse({
    body: {
      patientName: "",
      patientCondition: "Critical",
      bloodGroup: "A_POSITIVE",
      location: "",
      urgency: "High",
      contactPhone: "01700000000",
    },
  });
  assert(!parsedMissing.success, "Empty patientName or location must fail validation");

  // 5. Profile Requirement: Missing phone number
  console.log("  [5/15] Testing profile requirement: Missing phone number...");
  const resNoPhone = evaluateBloodProfileCompleteness({
    phoneNumber: "",
    bloodGroup: "A_POSITIVE",
  });
  assert(!resNoPhone.valid, "User without phone number must be rejected");
  assert(resNoPhone.missingFields.includes("phone number"), "Identifies missing phone number");

  // 6. Profile Requirement: Missing blood group
  console.log("  [6/15] Testing profile requirement: Missing blood group...");
  const resNoBlood = evaluateBloodProfileCompleteness({
    phoneNumber: "+8801712345678",
    bloodGroup: null,
  });
  assert(!resNoBlood.valid, "User without blood group must be rejected");
  assert(resNoBlood.missingFields.includes("blood group"), "Identifies missing blood group");

  // 7. Profile Requirement: Both missing
  console.log("  [7/15] Testing profile requirement: Both phone & blood group missing...");
  const resNone = evaluateBloodProfileCompleteness({
    phoneNumber: null,
    bloodGroup: null,
  });
  assert(!resNone.valid, "User with neither phone nor blood group must be rejected");
  assertEquals(resNone.missingFields.length, 2, "Both fields identified as missing");

  // 8. Profile Requirement: Complete profile
  console.log("  [8/15] Testing profile requirement: Complete profile allowed...");
  const resValid = evaluateBloodProfileCompleteness({
    phoneNumber: "01711223344",
    bloodGroup: "AB_POSITIVE",
  });
  assert(resValid.valid, "User with complete profile must be allowed to post");

  // 9. Authorization checks: Admin vs Author vs Unauthorized
  console.log("  [9/15] Testing Admin & Author authorization rules...");
  const post = { authorId: "user-author-123" };
  assert(
    canManageBloodPost(post, "user-author-123", "STUDENT"),
    "Author must be allowed to manage own post",
  );
  assert(
    canManageBloodPost(post, "admin-user-999", "ADMIN"),
    "Admin must be allowed to manage any post",
  );
  assert(
    !canManageBloodPost(post, "random-user-456", "STUDENT"),
    "Random user cannot manage another user's post",
  );

  // 10. Upper bounds check
  console.log("  [10/15] Testing upper bounds on inputs (patientName > 100, bags > 20)...");
  const parsedOversized = createBloodPostSchema.safeParse({
    body: {
      ...validPayload,
      patientName: "A".repeat(101),
      bagsNeeded: 21,
    },
  });
  assert(!parsedOversized.success, "Payload exceeding bounds must be rejected");

  // 11. Privacy masking for phone numbers
  console.log("  [11/15] Testing phone number privacy masking...");
  assertEquals(maskPhoneNumber("01712345678"), "017****678", "Masks standard mobile number");
  assertEquals(maskPhoneNumber("+8801812345678"), "+88****678", "Masks international number");
  assertEquals(maskPhoneNumber(null), null, "Returns null for null phone");

  // 12. Blood group symbol formatting & urgency normalization
  console.log("  [12/15] Testing blood group symbol formatting & urgency normalization...");
  assertEquals(formatBloodGroupSymbol("O_POSITIVE"), "O+", "Formats O_POSITIVE");
  assertEquals(formatBloodGroupSymbol("AB_NEGATIVE"), "AB-", "Formats AB_NEGATIVE");
  assertEquals(normalizeBloodUrgency(" standard "), "Standard", "Normalizes standard");

  // 13. Message & UUID param validation in respondBloodPostSchema
  console.log("  [13/15] Testing UUID params & message bounds on respondBloodPostSchema...");
  const validResponse = respondBloodPostSchema.safeParse({
    params: { id: VALID_UUID },
    body: { message: "I can donate tomorrow morning" },
  });
  assert(validResponse.success, "Valid response message & UUID must pass");
  const badUuidResponse = respondBloodPostSchema.safeParse({
    params: { id: "not-a-uuid" },
    body: { message: "Available" },
  });
  assert(!badUuidResponse.success, "Non-UUID param must fail validation");
  const tooLongResponse = respondBloodPostSchema.safeParse({
    params: { id: VALID_UUID },
    body: { message: "A".repeat(501) },
  });
  assert(!tooLongResponse.success, "Message > 500 chars must fail validation");

  // 14. Coordinate pairing and Null Island rejection
  console.log("  [14/15] Testing coordinate pairing & blank/0,0 rejection...");
  const emptyCoords = createBloodPostSchema.safeParse({
    body: { ...validPayload, latitude: "", longitude: "" },
  });
  assert(emptyCoords.success, "Blank coordinates should parse as undefined instead of 0");
  if (emptyCoords.success) {
    assertEquals(emptyCoords.data.body.latitude, undefined, "Blank latitude becomes undefined");
    assertEquals(emptyCoords.data.body.longitude, undefined, "Blank longitude becomes undefined");
  }
  const singleCoord = createBloodPostSchema.safeParse({
    body: { ...validPayload, latitude: 23.81 },
  });
  assert(!singleCoord.success, "Latitude without longitude must be rejected");
  const nullIsland = createBloodPostSchema.safeParse({
    body: { ...validPayload, latitude: 0, longitude: 0 },
  });
  assert(!nullIsland.success, "(0, 0) coordinates must be rejected");

  // 15. UUID params, feed query bounds & report schema
  console.log("  [15/15] Testing bloodPostIdParamSchema, feed query bounds & createBloodReportSchema...");
  assert(bloodPostIdParamSchema.safeParse({ params: { id: VALID_UUID } }).success, "Valid UUID param passes");
  assert(!bloodPostIdParamSchema.safeParse({ params: { id: "123" } }).success, "Invalid UUID param fails");
  assert(
    createBloodReportSchema.safeParse({
      params: { id: VALID_UUID },
      body: { reason: "SPAM", details: "Fake emergency post" },
    }).success,
    "Valid blood report payload passes",
  );
  assert(
    getBloodFeedQuerySchema.safeParse({
      query: { page: "1", limit: "15", urgency: "ALL", bloodGroup: "" },
    }).success,
    "Normalized ALL/blank feed filters pass",
  );

  console.log("\nAll 15 Campus Blood Module Unit Tests Passed Successfully!\n");
}

runBloodTests().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
