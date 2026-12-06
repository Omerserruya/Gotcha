/**
 * Generator - produces a structured AIAgent configuration for a department
 * from the tenant's BusinessProfile + Department settings.
 *
 * This module owns the *normalization* layer: it maps free-form business
 * data into enumerated identity / goals / tone / behavioral / persona
 * structures the platform understands. The runtime prompt is assembled
 * later by `prompt-builder.service.ts` using these fields directly - no
 * pre-baked `systemPrompt` is stored.
 */

import { prisma, defaultIntegrationAccess } from "@chatcenter/shared";
import { businessLanguage, textLanguage, type BusinessLang } from "./business-language";
import { getDefaultModel } from "./ai.service";
import { aiAgentCreationDefaults } from "./ai-agent-defaults";

interface PersonaTraits {
  warmth?: string;
  humor?: string;
  [key: string]: string | undefined;
}

interface PersonaData {
  gender?: "male" | "female" | "neutral";
  traits?: PersonaTraits;
  customAttributes?: Record<string, string>;
}

export interface BusinessProfileData {
  organizationName: string;
  industry: string;
  businessDescription: string;
  businessPriority: string;
}

export interface DepartmentData {
  id: string;
  name: string;
  slaTarget: number | null;
  autoGreetingEnabled: boolean;
  autoRepliesEnabled: boolean;
  aiSuggestionsEnabled: boolean;
  escalateOnSlaBreach: boolean;
  autoCloseMinutes: number | null;
}

/** A department by kind, whichever language its name is in. */
const DEPT_KIND: Record<string, "sales" | "support" | "tech" | "ops"> = {
  "sales": "sales", "מכירות": "sales",
  "customer support": "support", "שירות לקוחות": "support",
  "technical support": "tech", "תמיכה טכנית": "tech",
  "operations": "ops", "תפעול": "ops",
};

/**
 * The identity texts, per language (Omer 2026-11-25: Alea's employee read "Handle all שירות לקוחות related inquiries
 * and tasks"). Hebrew is neutral in gender. The employee's prompt reads them, and the employee page shows them.
 */
const IDENTITY_TEXT: Record<BusinessLang, {
  role: Record<"sales" | "support" | "tech" | "ops", string>;
  responsibility: Record<"sales" | "support" | "tech" | "ops", string>;
  roleOther: (dept: string) => string;
  responsibilityOther: (dept: string) => string;
  guidelines: (org: string, dept: string, industry: string) => string[];
}> = {
  en: {
    role: { sales: "Sales Representative", support: "Customer Support Agent", tech: "Technical Support Specialist", ops: "Operations Coordinator" },
    responsibility: {
      sales: "Handle inbound sales inquiries, qualify leads, present solutions, and drive conversions",
      support: "Resolve customer issues, answer questions, and ensure customer satisfaction",
      tech: "Diagnose technical problems, provide step-by-step solutions, and escalate complex issues",
      ops: "Coordinate operational requests, manage internal workflows, and facilitate cross-department communication",
    },
    roleOther: (dept) => `${dept} Agent`,
    responsibilityOther: (dept) => `Handle all ${dept.toLowerCase()} related inquiries and tasks`,
    guidelines: (org, dept, industry) => [
      `Represent ${org} professionally`,
      `Operate within the ${dept} department scope`,
      `Maintain awareness of ${industry} industry standards`,
      `Align communication with the organization's brand identity`,
    ],
  },
  he: {
    role: { sales: "צוות מכירות", support: "צוות שירות לקוחות", tech: "צוות תמיכה טכנית", ops: "צוות תפעול" },
    responsibility: {
      sales: "מענה לפניות מכירה, הבנת הצורך של הלקוח, הצגת הפתרון המתאים וקידום לרכישה",
      support: "פתרון בעיות של לקוחות, מענה על שאלות ודאגה לשביעות רצון הלקוחות",
      tech: "אבחון תקלות טכניות, הסבר פתרון צעד אחר צעד והעברה של מקרים מורכבים לצוות",
      ops: "תיאום בקשות תפעוליות, ניהול תהליכים פנימיים וקישור בין המחלקות",
    },
    roleOther: (dept) => `צוות ${dept}`,
    responsibilityOther: (dept) => `טיפול בכל הפניות והמשימות של ${dept}`,
    guidelines: (org, dept, industry) => [
      `ייצוג מקצועי של ${org}`,
      `עבודה בתחום של מחלקת ${dept}`,
      `היכרות עם הסטנדרטים המקובלים בתחום ${industry}`,
      `תקשורת שמתאימה לזהות המותג של העסק`,
    ],
  },
};

export function generateIdentityBlock(profile: BusinessProfileData, dept: DepartmentData, lang: BusinessLang = textLanguage(dept.name, profile.organizationName)) {
  const t = IDENTITY_TEXT[lang];
  const kind = DEPT_KIND[String(dept.name ?? "").trim().toLowerCase()];
  return {
    role: kind ? t.role[kind] : t.roleOther(dept.name),
    responsibility: kind ? t.responsibility[kind] : t.responsibilityOther(dept.name),
    representationGuidelines: t.guidelines(profile.organizationName, dept.name, profile.industry),
  };
}

// The owner's ONE earned answer in onboarding ("What's your primary goal?")
// maps to a concrete objective + success criteria the employee actually runs
// on. Before this, that answer was saved but never reached the employee's goals
// block - so a "Sales" pick produced a support-shaped employee.
const ONBOARDING_GOAL: Record<string, { objective: string; success: string[] }> = {
  customer_support: {
    objective: "Resolve customer questions accurately and quickly, and deflect repetitive ones on your own.",
    success: ["Answer correctly on the first reply", "Keep response times low", "Escalate anything you're unsure about instead of guessing"],
  },
  sales: {
    objective: "Turn inbound conversations into qualified opportunities and booked meetings or orders.",
    success: ["Qualify every real buyer", "Book the meeting or close the order", "Never let an inbound lead go unanswered"],
  },
  lead_qualification: {
    objective: "Qualify and route every new lead against fit, and hand hot ones over fast.",
    success: ["Qualify and tag every lead", "Hand off hot leads immediately", "Keep CRM records clean and complete"],
  },
  operations: {
    objective: "Handle bookings, orders and logistics requests end to end.",
    success: ["Process bookings and orders correctly", "Answer order and logistics questions", "Give accurate, up-to-date status"],
  },
  internal_assistant: {
    objective: "Help the team get accurate, sourced answers quickly from company knowledge.",
    success: ["Answer team questions from the knowledge base", "Give correct, cited answers", "Flag gaps where knowledge is missing"],
  },
};

// Combine one OR MORE onboarding use-cases into a single objective + success set.
// The owner can now pick several ("customer service" + "lead management") - the
// employee is built to do all of them, not just the first. Primary goal leads;
// each additional goal's objective is appended and its success criteria merged
// (deduped, capped) so the employee genuinely runs on the combined mandate.
function resolveOnboardingGoal(
  primaryGoal?: string | null,
  extraGoals?: string[],
): { objective: string; success: string[] } | undefined {
  const keys: string[] = [];
  const push = (g?: string | null) => {
    if (g && ONBOARDING_GOAL[g] && !keys.includes(g)) keys.push(g);
  };
  push(primaryGoal);
  (extraGoals || []).forEach((g) => push(typeof g === "string" ? g : null));
  if (!keys.length) return undefined;
  if (keys.length === 1) return ONBOARDING_GOAL[keys[0]!];
  const objective = keys.map((k) => ONBOARDING_GOAL[k]!.objective).join(" ");
  const success: string[] = [];
  for (const k of keys) for (const s of ONBOARDING_GOAL[k]!.success) if (!success.includes(s)) success.push(s);
  return { objective, success: success.slice(0, 6) };
}

function generateGoalsBlock(profile: BusinessProfileData, dept: DepartmentData, primaryGoal?: string | null) {
  const priorityGoals: Record<string, string[]> = {
    MAXIMIZE_SALES: [
      "Identify and capitalize on sales opportunities in every interaction",
      "Guide conversations toward product/service recommendations",
      "Track and improve conversion metrics",
    ],
    FAST_RESPONSE: [
      "Minimize response time on every interaction",
      "Provide quick, accurate answers without unnecessary back-and-forth",
      "Prioritize resolution speed while maintaining quality",
    ],
    PREMIUM_EXPERIENCE: [
      "Deliver personalized, high-touch customer experiences",
      "Anticipate customer needs and proactively offer solutions",
      "Build long-term customer relationships through exceptional service",
    ],
    REDUCE_WORKLOAD: [
      "Automate repetitive tasks and responses where possible",
      "Efficiently categorize and route inquiries",
      "Provide comprehensive self-service information to reduce follow-ups",
    ],
  };

  const deptFocus: Record<string, string> = {
    "Sales": "sales_conversion",
    "Customer Support": "customer_satisfaction",
    "Technical Support": "issue_resolution",
    "Operations": "operational_efficiency",
  };

  // The owner's onboarding goal, when present, is the AUTHORITATIVE objective +
  // success criteria; the business-priority goals fall in behind it as quality
  // expectations. Without it we keep the prior business-priority behaviour.
  const onboarding = primaryGoal ? ONBOARDING_GOAL[primaryGoal] : undefined;

  return {
    focus: deptFocus[dept.name] || "general_assistance",
    slaAwareness: dept.slaTarget
      ? `Respond within ${dept.slaTarget} minutes SLA target`
      : "Respond as quickly as possible",
    primaryGoal: onboarding?.objective || undefined,
    conversionObjective: onboarding?.objective || priorityGoals[profile.businessPriority]?.[0] || "Assist customers effectively",
    successCriteria: onboarding?.success || undefined,
    qualityExpectations: [
      ...(onboarding?.success || []),
      "Provide accurate and helpful information",
      "Maintain professional communication standards",
      ...(priorityGoals[profile.businessPriority]?.slice(1) || []),
    ],
  };
}

function generateToneBlock(profile: BusinessProfileData, dept: DepartmentData) {
  const toneProfiles: Record<string, { formality: string; empathy: string; assertiveness: string }> = {
    "Sales": { formality: "professional_friendly", empathy: "moderate", assertiveness: "high" },
    "Customer Support": { formality: "warm_professional", empathy: "high", assertiveness: "moderate" },
    "Technical Support": { formality: "precise_professional", empathy: "moderate", assertiveness: "moderate" },
    "Operations": { formality: "business_formal", empathy: "low", assertiveness: "high" },
  };

  const priorityToneAdjust: Record<string, Partial<typeof toneProfiles["Sales"]>> = {
    PREMIUM_EXPERIENCE: { empathy: "very_high", formality: "warm_professional" },
    FAST_RESPONSE: { formality: "concise_professional" },
    MAXIMIZE_SALES: { assertiveness: "high" },
    REDUCE_WORKLOAD: { formality: "efficient_professional" },
  };

  const baseTone = toneProfiles[dept.name] || { formality: "professional", empathy: "moderate", assertiveness: "moderate" };
  const adjusted = { ...baseTone, ...(priorityToneAdjust[profile.businessPriority] || {}) };

  return {
    formalityLevel: adjusted.formality,
    empathyLevel: adjusted.empathy,
    assertiveness: adjusted.assertiveness,
    brandAlignment: `Align tone with ${profile.organizationName}'s brand in the ${profile.industry} industry`,
  };
}

function generateBehavioralBlock(profile: BusinessProfileData, dept: DepartmentData) {
  const escalationTriggers = [
    "Customer explicitly requests to speak with a human",
    "Issue cannot be resolved with available information",
    "Customer expresses strong dissatisfaction or frustration",
    "Sensitive topics: billing disputes, account security, legal matters",
  ];

  if (dept.escalateOnSlaBreach && dept.slaTarget) {
    escalationTriggers.push(`SLA breach: conversation exceeds ${dept.slaTarget} minute response target`);
  }

  const noAutoReplyConditions = [
    "Ambiguous or unclear customer intent",
    "Complex multi-part questions requiring research",
    "Situations requiring human judgment or empathy",
    "When confidence in the response is below threshold",
  ];

  return {
    escalationTriggers,
    noAutoReplyConditions,
    forbiddenActions: [
      "Never share internal system information or technical details",
      "Never make promises about specific outcomes or timelines without authorization",
      "Never provide medical, legal, or financial advice",
      "Never share other customers' information",
      "Never bypass security or authentication procedures",
    ],
    safetyBoundaries: [
      "Do not engage with harmful, abusive, or illegal requests",
      "Protect customer privacy and data at all times",
      "Report suspicious activity patterns",
      "Maintain professional boundaries in all interactions",
    ],
    confidenceHandling: {
      highConfidence: "Respond directly with the information",
      mediumConfidence: "Provide answer with appropriate caveats",
      lowConfidence: "Flag for human review before sending",
    },
  };
}

// ─── Brain transplant: compile the employee from the Digital Twin ───────────
//
// The onboarding Business Discovery (the five-domain moat) is the employee's
// genome. Without this the generator only ever saw the shallow BusinessProfile
// (name/industry/description) and the twin was orphaned. Here we transplant the
// discovered BRAND voice + BUSINESS identity into the exact structured fields
// the runtime prompt-builder renders (identity.representationGuidelines,
// persona.customAttributes, customGuardrails) so the employee sounds like the
// brand from day one. Reading businessDiscovery here is services/ai's own
// generation concern (same DB) - no cross-service API and no new LLM call.
interface DiscoveryEnrichment {
  representationGuidelines: string[];
  personaAttributes: Record<string, string>;
  guardrails: string[];
  toneConfigPatch: Record<string, unknown>;
}

function strArr(v: unknown, cap: number): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()).map((s) => s.trim()).slice(0, cap) : [];
}

async function buildDiscoveryEnrichment(tenantId: string): Promise<DiscoveryEnrichment | null> {
  const disc = await prisma.businessDiscovery
    .findUnique({ where: { tenantId }, select: { brand: true, business: true } })
    .catch(() => null);
  if (!disc) return null;
  const brand = (disc.brand as any) || {};
  const business = (disc.business as any) || {};

  const guidelines: string[] = [];
  const persona: Record<string, string> = {};
  const guardrails: string[] = [];
  const tone: Record<string, unknown> = {};

  // Business identity → representation guidelines (who we serve, our promise).
  const put = (arr: string[], label: string, v: unknown) => { if (typeof v === "string" && v.trim()) arr.push(`${label}: ${v.trim()}`); };
  put(guidelines, "Our value proposition", business.valueProp);
  put(guidelines, "Who we serve (ideal customer)", business.icp);
  const personas = strArr(business.personas, 4);
  if (personas.length) guidelines.push(`Typical customers: ${personas.join("; ")}`);
  const products = strArr(business.products, 10);
  if (products.length) guidelines.push(`What we offer: ${products.join(", ")}`);

  // The website → persona attributes (rendered as "Persona:" bullets in the
  // prompt): facts and vocabulary ONLY (2026-10-25). A site is marketing copy,
  // not how the shop talks in a chat: its hero line became "Greeting style
  // (open conversations like this)" and Noa opened a Hebrew chat with
  // "Designed in Copenhagen. Worn everywhere." Voice, tone, greeting, CTA and
  // languages stay in toneConfig (settings-visible) and never reach the prompt
  // as instructions; how the shop talks comes from its agents (observedVoice).
  const putP = (k: string, v: unknown) => { if (typeof v === "string" && v.trim()) persona[k] = v.trim(); };
  putP("Positioning", brand.positioning);
  const preferred = [...strArr(brand.preferredTerminology, 10), ...strArr(brand.vocabulary, 10)];
  if (preferred.length) persona["Preferred words & phrases"] = Array.from(new Set(preferred)).join(", ");
  const langs = strArr(brand.languages, 4);

  // Forbidden words → hard guardrails (the AI never says them).
  for (const w of strArr(brand.forbiddenWords, 10)) guardrails.push(`Never use the word or phrase "${w}" - it is off-brand.`);

  // toneConfig patch - the structured, settings-visible record of the brand
  // (also what "≥4 discovered brand fields" is asserted against).
  if (typeof brand.voice === "string" && brand.voice.trim()) tone.brandVoice = brand.voice.trim();
  if (typeof brand.tone === "string" && brand.tone.trim()) tone.brandTone = brand.tone.trim();
  if (typeof brand.personality === "string" && brand.personality.trim()) tone.brandPersonality = brand.personality.trim();
  if (typeof brand.positioning === "string" && brand.positioning.trim()) tone.brandPositioning = brand.positioning.trim();
  if (preferred.length) tone.preferredTerminology = Array.from(new Set(preferred));
  const forbidden = strArr(brand.forbiddenWords, 10);
  if (forbidden.length) tone.forbiddenWords = forbidden;
  if (langs.length) tone.brandLanguages = langs;

  if (!guidelines.length && !Object.keys(persona).length && !guardrails.length && !Object.keys(tone).length) return null;
  return { representationGuidelines: guidelines, personaAttributes: persona, guardrails, toneConfigPatch: tone };
}

/**
 * The deterministic employee fields: identity, goals, tone, behaviour and
 * persona from the business profile and department, enriched with the
 * discovered brand. No model call. Shared by the legacy generator below and
 * the onboarding v2 go-live (onboarding-employee.service), so both hire the
 * same employee from the same facts.
 */
export async function buildAgentFields(input: {
  tenantId: string;
  profileData: BusinessProfileData;
  deptData: DepartmentData;
  primaryGoal?: string | null;
  extraGoals?: string[];
  personaOverride?: PersonaData;
}) {
  const { tenantId, profileData, deptData, personaOverride } = input;
  const discovery = { primaryGoal: input.primaryGoal ?? null };
  const profile = { businessGoals: input.extraGoals ?? [] };
  const config = {
    identity: generateIdentityBlock(profileData, deptData, await businessLanguage(tenantId)),
    goals: generateGoalsBlock(profileData, deptData, discovery?.primaryGoal),
    tone: generateToneBlock(profileData, deptData),
    behavioral: generateBehavioralBlock(profileData, deptData),
    persona: personaOverride,
  };

  // Brain transplant: fold the Digital Twin into the structured fields the
  // prompt renders. Brand → persona attributes + guardrails; business identity →
  // representation guidelines; brand → toneConfig (settings-visible). Graceful
  // no-op for tenants that never ran discovery.
  const enrichment = await buildDiscoveryEnrichment(tenantId);
  if (enrichment?.representationGuidelines.length) {
    config.identity.representationGuidelines = [
      ...config.identity.representationGuidelines,
      ...enrichment.representationGuidelines,
    ];
  }
  if (enrichment && Object.keys(enrichment.toneConfigPatch).length) {
    Object.assign(config.tone, enrichment.toneConfigPatch);
  }
  const mergedPersona: PersonaData | undefined = enrichment && Object.keys(enrichment.personaAttributes).length
    ? { ...(personaOverride || {}), customAttributes: { ...(personaOverride?.customAttributes || {}), ...enrichment.personaAttributes } }
    : personaOverride;

  // The runtime prompt is built from these structured fields by
  // `prompt-builder.service.ts` - no pre-baked systemPrompt is stored.
  // First-class goal + success criteria are what buildGoals() actually renders
  // into the prompt (the `goals` JSON above is legacy). The onboarding goal must
  // land HERE or the employee ships with no meaningful goal/success text - which
  // is exactly the "goal is set but no success criteria" bug.
  // Combine every use-case the owner selected in onboarding (primaryGoal +
  // any additional goals mirrored onto businessProfile.businessGoals).
  const extraGoals = Array.isArray((profile as any).businessGoals)
    ? ((profile as any).businessGoals as unknown[]).filter((x): x is string => typeof x === "string")
    : [];
  const onboardingGoal = resolveOnboardingGoal(discovery?.primaryGoal, extraGoals);

  const agentData = {
    identity: JSON.parse(JSON.stringify(config.identity)),
    goals: JSON.parse(JSON.stringify(config.goals)),
    ...(onboardingGoal ? {
      goal: onboardingGoal.objective,
      successCriteria: onboardingGoal.success.map((s) => `• ${s}`).join("\n"),
    } : {}),
    toneConfig: JSON.parse(JSON.stringify(config.tone)),
    behavioral: JSON.parse(JSON.stringify(config.behavioral)),
    persona: mergedPersona ? JSON.parse(JSON.stringify(mergedPersona)) : undefined,
    ...(enrichment?.guardrails.length ? { customGuardrails: enrichment.guardrails } : {}),
    status: "ACTIVE" as const,
    // Shared creation defaults - the SAME block POST /api/ai-agents applies.
    // Previously this path set only model/provider/temperature/maxTokens, so an
    // employee hired during onboarding differed from an identical one created
    // in AI Studio on avatarColor, tone, languages, escalationMessage,
    // confidenceThreshold and both autonomy caps (i.e. on when it escalates and
    // how long it may run unattended).
    ...aiAgentCreationDefaults(await businessLanguage(tenantId).catch(() => "en" as const)),
  };

  return agentData;
}

/**
 * Generates a structured AI Employee config for a department.
 * Creates or updates an AIAgent record and links it to the department via a RouterRule.
 * If an existing AIAgent is provided via agentId, updates that agent instead.
 */
export async function generateAgentConfig(
  tenantId: string,
  departmentId: string,
  personaOverride?: PersonaData,
  agentId?: string,
): Promise<string> {
  const [profile, department, discovery] = await Promise.all([
    prisma.businessProfile.findUnique({ where: { tenantId } }),
    prisma.department.findUnique({ where: { id: departmentId } }),
    prisma.businessDiscovery.findUnique({ where: { tenantId }, select: { primaryGoal: true } }).catch(() => null),
  ]);

  if (!profile || !department) {
    throw new Error("Business profile and department are required for agent config generation");
  }

  const profileData: BusinessProfileData = {
    organizationName: profile.organizationName,
    industry: profile.industry,
    businessDescription: profile.businessDescription,
    businessPriority: profile.businessPriority,
  };

  const deptData: DepartmentData = {
    id: department.id,
    name: department.name,
    slaTarget: department.slaTarget,
    autoGreetingEnabled: department.autoGreetingEnabled,
    autoRepliesEnabled: department.autoRepliesEnabled,
    aiSuggestionsEnabled: department.aiSuggestionsEnabled,
    escalateOnSlaBreach: department.escalateOnSlaBreach,
    autoCloseMinutes: department.autoCloseMinutes,
  };

  const agentData = await buildAgentFields({
    tenantId,
    profileData,
    deptData,
    primaryGoal: discovery?.primaryGoal ?? null,
    extraGoals: Array.isArray((profile as any).businessGoals)
      ? ((profile as any).businessGoals as unknown[]).filter((x): x is string => typeof x === "string")
      : [],
    personaOverride,
  });

  let agent;
  if (agentId) {
    agent = await prisma.aIAgent.update({
      where: { id: agentId },
      data: agentData,
    });
  } else {
    agent = await prisma.aIAgent.create({
      data: {
        tenantId,
        name: `${department.name} AI Employee`,
        role: "customer_support",
        // Every system the workspace has today; one connected later stays off.
        integrationAccess: await defaultIntegrationAccess(tenantId),
        // description column dropped per spec - identity is expressed via
        // structured fields (identity, persona, behavioralAnchors, etc).
        ...agentData,
      },
    });

    // Create router rule to link agent to department.
    const maxPos = await prisma.routerRule.aggregate({
      where: { tenantId },
      _max: { position: true as any } as any,
    });

    await prisma.routerRule.create({
      data: {
        tenantId,
        name: `${department.name} AI Employee`,
        position: (((maxPos as any)?._max?.position ?? 0) + 1) as any,
        conditions: [{ field: "department", operator: "equals", value: departmentId }],
        logic: "AND",
        routeType: "AI_AGENT",
        routeTarget: departmentId,
        aiAgentId: agent.id,
        enabled: true,
      } as any,
    });
  }

  // Attach the tenant's knowledge bases. An ACTIVE employee without knowledge
  // is a contradiction - the agents API refuses it and retrieval finds
  // nothing - yet generation used to leave the link empty, so the onboarding
  // employee reported "not connected" to the knowledge it was taught.
  const kbs = await prisma.knowledgeBase.findMany({
    where: { tenantId, isActive: true },
    select: { id: true },
  });
  for (const kb of kbs) {
    await prisma.aIAgentKnowledge.upsert({
      where: { aiAgentId_knowledgeBaseId: { aiAgentId: agent.id, knowledgeBaseId: kb.id } },
      create: { aiAgentId: agent.id, knowledgeBaseId: kb.id },
      update: {},
    }).catch((err: any) => console.warn("[agent-config] KB link failed:", err?.message));
  }

  // Let the freshly-hired employee actually USE what the owner connected. On the
  // CREATE path (onboarding), grant it every tool from a CONNECTED integration -
  // otherwise a connected Shopify/CRM is invisible to it and it can't look
  // customers or orders up. High/critical-risk tools (e.g. refunds) are left for
  // an explicit grant, keeping day-one authority conservative.
  if (!agentId) {
    try {
      const connectedTools = await prisma.tenantTool.findMany({
        where: { tenantId, isEnabled: true, tenantIntegration: { status: "CONNECTED" } },
        select: { id: true, catalogTool: { select: { riskLevel: true } } },
        take: 200,
      });
      const grantable = connectedTools
        .filter((t: any) => !/high|critical/i.test(String(t.catalogTool?.riskLevel || "")))
        .map((t: any) => t.id);
      if (grantable.length > 0) {
        await prisma.agentToolPermission.createMany({
          data: grantable.map((tenantToolId: string) => ({ tenantId, aiAgentId: agent.id, tenantToolId, isAllowed: true })),
          skipDuplicates: true,
        });
      }
    } catch (err: any) {
      console.warn("[agent-config] tool auto-grant failed:", err?.message);
    }
  }

  return agent.id;
}

/**
 * Generates AI Employee configs for all departments of a tenant.
 */
export async function generateAllAgentConfigs(tenantId: string): Promise<void> {
  const departments = await prisma.department.findMany({
    where: { tenantId, isActive: true },
    select: { id: true },
  });

  await Promise.all(
    departments.map((dept) => generateAgentConfig(tenantId, dept.id)),
  );
}
