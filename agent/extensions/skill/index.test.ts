import { describe, expect, it } from "bun:test";

const { __test__ } = await import("./index");

describe("skill extension lookup", () => {
	const loaded = __test__.extractLoadedSkills([
		{
			name: "team-skills",
			description: "Shared procedures",
			filePath: "/repo/.pi/skills/release-checklist.md",
			baseDir: "/repo/.pi/skills",
			disableModelInvocation: false,
		},
		{
			name: "role-architect",
			description: "Architecture guidance",
			filePath: "/repo/.pi/skills/role-architect/SKILL.md",
			baseDir: "/repo/.pi/skills/role-architect",
			disableModelInvocation: true,
		},
	]);

	it("resolves by canonical skill name", () => {
		const lookup = __test__.createSkillLookup(loaded);
		const resolved = __test__.resolveSkillRecord(lookup, "role-architect", "/repo");
		expect(resolved?.filePath).toBe("/repo/.pi/skills/role-architect/SKILL.md");
	});

	it("resolves root markdown skills by inferred filename alias", () => {
		const lookup = __test__.createSkillLookup(loaded);
		const resolved = __test__.resolveSkillRecord(lookup, "release-checklist", "/repo");
		expect(resolved?.name).toBe("team-skills");
		expect(resolved?.filePath).toBe("/repo/.pi/skills/release-checklist.md");
	});

	it("resolves by path when the skill is already loaded", () => {
		const lookup = __test__.createSkillLookup(loaded);
		expect(__test__.resolveSkillRecord(lookup, "/repo/.pi/skills/release-checklist.md", "/repo")?.name).toBe(
			"team-skills",
		);
		expect(__test__.resolveSkillRecord(lookup, ".pi/skills/release-checklist.md", "/repo")?.name).toBe(
			"team-skills",
		);
	});

	it("does not resolve unknown skills", () => {
		const lookup = __test__.createSkillLookup(loaded);
		expect(__test__.resolveSkillRecord(lookup, "missing-skill", "/repo")).toBeNull();
	});

	it("hides explicit-only skills from the not-found suggestions", () => {
		const lookup = __test__.createSkillLookup(loaded);
		expect(__test__.availableSkillNames(lookup)).toEqual(["team-skills"]);
	});
});

describe("skill prompt section", () => {
	const visible = {
		name: "role-architect",
		description: "Architecture guidance",
		filePath: "/repo/.pi/skills/role-architect/SKILL.md",
		baseDir: "/repo/.pi/skills/role-architect",
	};

	it("names the skill tool above the catalog", () => {
		const section = __test__.buildSkillsSection([visible]);
		expect(section).toContain("Load a skill with the `skill` tool");
		expect(section).not.toContain("Use the read tool");
		expect(section).toContain("<name>role-architect</name>");
		expect(section?.match(/<available_skills>/g)).toHaveLength(1);
	});

	it("renders nothing without skills", () => {
		expect(__test__.buildSkillsSection([])).toBeUndefined();
	});

	it("leaves explicit-only skills out of the catalog", () => {
		const section = __test__.buildSkillsSection([
			visible,
			{ ...visible, name: "hidden", filePath: "/repo/hidden/SKILL.md", disableModelInvocation: true },
		]);
		expect(section).toContain("<name>role-architect</name>");
		expect(section).not.toContain("<name>hidden</name>");
	});

	it("keeps the catalog when the header is replaced", () => {
		const catalog = "<available_skills>\n  <skill>\n    <name>debug</name>\n  </skill>\n</available_skills>";
		const section = __test__.steerSkillsSection(`stale header\n\n${catalog}`);
		expect(section).toContain(catalog);
		expect(section).not.toContain("stale header");
	});

	it("declines to steer when the catalog tag is gone", () => {
		expect(
			__test__.steerSkillsSection("Load a skill's file when the task matches its description."),
		).toBeUndefined();
	});
});
