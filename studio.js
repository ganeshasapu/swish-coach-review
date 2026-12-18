import { loadVideo, setSpeed, step, toggle } from "./player.js";

const $ = (id) => document.getElementById(id);
const escapeText = (value) =>
	String(value)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
const pad = (n) => String(n).padStart(2, "0");
const slugify = (raw) =>
	String(raw ?? "")
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);

const groups = {
	set_point_alignment: "Set point & arms",
	release_trajectory: "Release & arc",
	follow_through_consistency: "Follow-through & balance",
	leg_load_dip: "Legs & dip",
	stance_routine: "Stance & footwork",
	kinetic_sequencing: "Tempo & rhythm",
};

const drafts = new Map();
const draftMeta = new Map(); // per-clip UI metadata: { votes, outcomeTouched, cleanMarked, editBasics }
const clearedTags = new WeakMap();
const staticMode = Boolean(window.SWISH_STATIC);
let staticDatasetCache = null;

let clips = [];
let taxonomy = { flaws: [], good: [] };
let labels = {};
let reviewers = [];
let publicMode = staticMode;
let activeReviewerSlug = null;
let coachName = "";
let clip = null;
let draft = null;
let meta = null;
let filter = "All";
let shot = 0;
let busy = false;
let searchQuery = "";
let moreOpen = false;
let goodOpen = false;
let timer;

function staticStorageKey(slug = activeReviewerSlug) {
	return `swish_coach_reviews_v1_${slug || "coach"}`;
}

function loadStaticLabels(slug = activeReviewerSlug) {
	try {
		const raw = localStorage.getItem(staticStorageKey(slug));
		const parsed = raw ? JSON.parse(raw) : {};
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? parsed
			: {};
	} catch {
		return {};
	}
}

function saveStaticLabels(nextLabels, slug = activeReviewerSlug) {
	try {
		localStorage.setItem(staticStorageKey(slug), JSON.stringify(nextLabels));
	} catch {}
}

function computeLocalAgreement(map) {
	const votes = Object.values(map)
		.filter((l) => l.reviewStatus !== "needs_recheck")
		.flatMap((l) => Object.values(l.aiVerdicts ?? {}));
	const confirmed = votes.filter((v) => v === "confirmed").length;
	return {
		confirmed,
		total: votes.length,
		percent: votes.length ? Math.round((100 * confirmed) / votes.length) : null,
	};
}

function buildStaticSavedLabel(payload, targetClip) {
	const aiVerdicts = {};
	for (const item of targetClip?.ai?.items ?? []) {
		const matches =
			item.field === "expectedFlaws"
				? payload.expectedFlaws.includes(String(item.value))
				: payload[item.field] === item.value;
		aiVerdicts[`${item.field}:${item.value}`] = matches
			? "confirmed"
			: "rejected";
	}
	const aiFlawCount = (targetClip?.ai?.items ?? []).filter(
		(p) => p.field === "expectedFlaws",
	).length;
	const confirmedAll =
		Boolean(targetClip?.ai) &&
		!Object.values(aiVerdicts).includes("rejected") &&
		payload.expectedFlaws.length === aiFlawCount;
	return {
		expectedShots: payload.expectedShots,
		expectedOutcomes: payload.expectedOutcomes,
		expectedFlaws: payload.expectedFlaws,
		expectedGood: payload.expectedGood,
		handedness: payload.handedness,
		cameraView: payload.cameraView,
		split: payload.split ?? "dev",
		notes: payload.notes ?? "",
		labeledAt: new Date().toISOString(),
		reviewStatus:
			payload.reviewStatus === "needs_recheck"
				? "needs_recheck"
				: confirmedAll
					? "confirmed_ai"
					: "edited",
		aiVerdicts,
		...(payload.reviewerName ? { reviewerName: payload.reviewerName } : {}),
	};
}

function notify(message) {
	clearTimeout(timer);
	$("toast").textContent = message;
	$("toast").hidden = false;
	timer = setTimeout(() => {
		$("toast").hidden = true;
	}, 3400);
}

function apiUrl(base) {
	if (!activeReviewerSlug) return base;
	const sep = base.includes("?") ? "&" : "?";
	return `${base}${sep}reviewer=${encodeURIComponent(activeReviewerSlug)}`;
}

async function request(url, data) {
	const response = await fetch(
		apiUrl(url),
		data
			? {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(data),
				}
			: {},
	);
	const result = await response.json();
	if (!response.ok) throw Error(result.error || "Request failed.");
	return result;
}

function showAgreement(stats) {
	$("agreement").textContent = stats?.total
		? `${stats.percent}% AI agreement`
		: "";
	$("agreement").title = stats?.total
		? `${stats.confirmed} of ${stats.total} AI calls agreed on reviewed clips`
		: "";
}

const isLabeled = (c) =>
	Boolean(labels[c.id] && labels[c.id].reviewStatus !== "needs_recheck");

function availableFilters() {
	return publicMode
		? ["All", "To do", "Done", "Skipped"]
		: ["All", "To do", "Done", "Skipped", "dev", "holdout", "negative"];
}

function filtered() {
	return clips.filter((c) => {
		const saved = labels[c.id];
		switch (filter) {
			case "All":
				return true;
			case "To do":
				return !isLabeled(c);
			case "Done":
				return isLabeled(c);
			case "Skipped":
				return saved?.reviewStatus === "needs_recheck";
			default:
				return (saved ?? c.initial).split === filter;
		}
	});
}

function aiFlawItems(c = clip) {
	if (!c?.ai) return [];
	return [...c.ai.items]
		.filter((p) => p.field === "expectedFlaws")
		.sort((a, b) => Number(!!b.coach) - Number(!!a.coach));
}

function aiSingleValue(c, field) {
	if (!c?.ai) return null;
	const matches = c.ai.items.filter((p) => p.field === field);
	return matches.length === 1 ? matches[0].value : null;
}

function createFreshDraft(c) {
	const saved = labels[c.id];
	if (saved) {
		const votes = {};
		for (const p of aiFlawItems(c)) {
			votes[p.value] = saved.expectedFlaws.includes(p.value)
				? "agree"
				: "disagree";
		}
		return {
			data: structuredClone({
				expectedShots: saved.expectedShots,
				expectedOutcomes: saved.expectedOutcomes,
				expectedFlaws: saved.expectedFlaws,
				expectedGood: saved.expectedGood,
				handedness: saved.handedness,
				cameraView: saved.cameraView,
				split: saved.split,
				notes: saved.notes,
			}),
			ui: {
				votes,
				outcomeTouched: true,
				cleanMarked: saved.expectedShots > 0 && saved.expectedFlaws.length === 0,
				editBasics: false,
			},
		};
	}

	const predShots = aiSingleValue(c, "expectedShots");
	const expectedShots =
		typeof predShots === "number" ? predShots : c.initial.expectedShots;
	const predHand = aiSingleValue(c, "handedness");
	const predView = aiSingleValue(c, "cameraView");
	return {
		data: {
			expectedShots,
			expectedOutcomes: Array.from({ length: expectedShots }, () => "UNKNOWN"),
			expectedFlaws: [],
			expectedGood: [],
			handedness: predHand ?? c.initial.handedness,
			cameraView: predView ?? c.initial.cameraView,
			split: c.initial.split,
			notes: "",
		},
		ui: {
			votes: {},
			outcomeTouched: expectedShots === 0,
			cleanMarked: false,
			editBasics: false,
		},
	};
}

function updateCoachHeader() {
	$("coachNameLabel").textContent = coachName
		? coachName
		: publicMode
			? "Enter your name"
			: "Local (Primary)";
	$("exportLink").href = apiUrl("/api/export");
	const shareBtn = $("shareReviewsBtn");
	if (shareBtn) {
		shareBtn.hidden = !staticMode;
		const done = clips.filter(isLabeled).length;
		shareBtn.textContent = done
			? `Send Reviews (${done}/${clips.length})`
			: "Send Reviews";
	}
}

function renderReviewerBar() {
	const bar = $("reviewerBar");
	if (publicMode || !reviewers || reviewers.length <= 1) {
		bar.hidden = true;
		return;
	}
	bar.hidden = false;
	bar.innerHTML = `<select id="reviewerSelect" aria-label="Switch reviewer">${reviewers
		.map(
			(r) =>
				`<option value="${escapeText(r.slug ?? "")}" ${(r.slug ?? "") === (activeReviewerSlug ?? "") ? "selected" : ""}>${escapeText(r.name)} (${r.labeledCount}/${clips.length})</option>`,
		)
		.join("")}</select>`;
	$("reviewerSelect").onchange = async (e) => {
		const slug = e.target.value || null;
		const found = reviewers.find((r) => (r.slug ?? "") === (slug ?? ""));
		activeReviewerSlug = slug;
		coachName = slug ? (found?.name ?? slug) : "";
		drafts.clear();
		draftMeta.clear();
		await bootstrap();
	};
}

function renderQueue() {
	const doneCount = clips.filter(isLabeled).length;
	$("meter").max = clips.length;
	$("meter").value = doneCount;
	$("progress").textContent = `${doneCount} / ${clips.length} done`;
	$("filters").innerHTML = availableFilters()
		.map((f) => `<button aria-pressed="${filter === f}">${f}</button>`)
		.join("");
	const list = filtered();
	$("queue").innerHTML =
		list
			.map((c) => {
				const saved = labels[c.id];
				const status = drafts.has(c.id)
					? "Unsaved"
					: isLabeled(c)
						? "Done"
						: saved
							? "Recheck"
							: "To do";
				const cleanTitle = c.title
					.replace(/^(Holdout|Negative Non-Shot) — /, "")
					.split(" — ")[0];
				const sub = saved
					? saved.expectedShots === 0
						? "Not a shot"
						: `${saved.expectedOutcomes.map((o) => (o === "UNKNOWN" ? "?" : o)).join("/")} · ${saved.expectedFlaws.length ? saved.expectedFlaws.length + " flaw" + (saved.expectedFlaws.length > 1 ? "s" : "") : "Clean"}`
					: `${c.durationSec.toFixed(1)}s`;
				return `<button data-index="${clips.indexOf(c)}" aria-current="${clip === c}" title="${escapeText(c.title)}">
			<b>${pad(clips.indexOf(c) + 1)}</b>
			<span>${escapeText(cleanTitle)}<small>${escapeText(sub)}</small></span>
			<i data-status="${status}">${status === "Unsaved" ? "•" : status === "Recheck" ? "↷" : isLabeled(c) ? "✓" : ""}</i>
		</button>`;
			})
			.join("") || "<p>No clips in this filter.</p>";
	$("prev").disabled = list.indexOf(clip) <= 0;
	$("next").disabled = !list.length || list.indexOf(clip) === list.length - 1;
	renderActionBar();
}

function renderActionBar() {
	if (!clip || !draft) return;
	const statusEl = $("status");
	if (drafts.has(clip.id)) {
		statusEl.textContent = "Unsaved changes";
		statusEl.className = "statusBadge unsaved";
	} else if (isLabeled(clip)) {
		statusEl.textContent = "Saved";
		statusEl.className = "statusBadge saved";
	} else if (labels[clip.id]) {
		statusEl.textContent = "Skipped for recheck";
		statusEl.className = "statusBadge unsaved";
	} else {
		statusEl.textContent = "Not saved yet";
		statusEl.className = "statusBadge";
	}

	let summary = "";
	if (draft.expectedShots === 0) {
		summary = "Not a shot · Ready to save";
	} else {
		const outcomeText = draft.expectedOutcomes
			.map((o) => (o === "MAKE" ? "Make" : o === "MISS" ? "Miss" : "Can't tell"))
			.join(", ");
		const flawText = draft.expectedFlaws.length
			? `${draft.expectedFlaws.length} flaw${draft.expectedFlaws.length === 1 ? "" : "s"} checked`
			: meta.cleanMarked
				? "Clean form"
				: "No flaws checked yet";
		summary = `${outcomeText} · ${flawText}`;
	}
	$("summaryLine").textContent = summary;
}

function select(c) {
	if (busy || !c) return;
	clip = c;
	if (drafts.has(c.id)) {
		draft = drafts.get(c.id);
		meta = draftMeta.get(c.id);
	} else {
		const fresh = createFreshDraft(c);
		draft = fresh.data;
		meta = fresh.ui;
	}
	shot = 0;
	searchQuery = "";
	moreOpen = false;
	$("number").textContent =
		`CLIP ${pad(clips.indexOf(c) + 1)} OF ${clips.length}  ·  ${c.durationSec.toFixed(1)}s`;
	$("title").textContent = c.title
		.replace(/^(Holdout|Negative Non-Shot) — /, "")
		.trim();
	$("rail").classList.remove("open");
	renderQueue();
	renderPanel();
	$("scroll").scrollTop = 0;
	$("queue")
		.querySelector('[aria-current="true"]')
		?.scrollIntoView({ block: "nearest" });
	loadVideo(c, (i) => {
		if (i < draft.expectedShots) {
			shot = i;
			renderStepOutcome();
		}
	});
}

function move(delta) {
	const list = filtered();
	select(list[list.indexOf(clip) + delta]);
}

function renderStepOutcome() {
	const n = draft.expectedShots;
	const badgeClass = meta.outcomeTouched ? "stepBadge done" : "stepBadge";
	const tagHtml =
		n === 0
			? '<span class="stepTag good">Not a shot</span>'
			: meta.outcomeTouched
				? '<span class="stepTag good">Selected</span>'
				: '<span class="stepTag warn">Pick one</span>';

	const outcomesHtml =
		n === 0
			? `<div class="nonShotNotice">✓ Marked as not a shot (dribbling or warm-up). Click <b>Save &amp; Next Clip</b> below.</div>`
			: `<div class="outcomeGroup">${draft.expectedOutcomes
					.map((value, i) => {
						const pressed = (opt) =>
							meta.outcomeTouched && value === opt ? "true" : "false";
						return `<div class="outcomeRow">
							${n > 1 ? `<span class="outcomeLabel ${shot === i ? "activeShot" : ""}">Shot ${i + 1}${shot === i ? " · active" : ""}</span>` : ""}
							<div class="outcomeBtns" role="group" aria-label="${n > 1 ? `Shot ${i + 1} result` : "Shot result"}">
								<button type="button" class="outcomeBtn" data-outcome="${i}" data-value="MAKE" aria-pressed="${pressed("MAKE")}">✓ Make</button>
								<button type="button" class="outcomeBtn" data-outcome="${i}" data-value="MISS" aria-pressed="${pressed("MISS")}">✕ Miss</button>
								<button type="button" class="outcomeBtn" data-outcome="${i}" data-value="UNKNOWN" aria-pressed="${pressed("UNKNOWN")}">? Can't tell</button>
							</div>
						</div>`;
					})
					.join("")}</div>`;

	const countButtons = [
		{ v: 1, label: "1 shot" },
		{ v: 2, label: "2 shots" },
		{ v: 3, label: n >= 3 ? `${n} shots` : "3+" },
		{ v: 0, label: "Not a shot" },
	];

	$("stepOutcome").innerHTML = `
		<div class="stepHead">
			<span class="${badgeClass}">${meta.outcomeTouched ? "✓" : "1"}</span>
			<div class="stepTitleWrap">
				<div class="stepTitleRow">
					<h2>Did the shot go in?</h2>
					${tagHtml}
				</div>
				<p class="stepSub">Watch the ball at the rim. If the hoop isn't visible, tap <b>Can't tell</b>.</p>
			</div>
		</div>
		${outcomesHtml}
		<div class="shotCountRow">
			<span>Shots in this clip</span>
			<div class="miniPills" role="group" aria-label="Shot count">
				${countButtons
					.map(
						(b) =>
							`<button type="button" data-count-set="${b.v}" aria-pressed="${(b.v === 3 ? n >= 3 : n === b.v) ? "true" : "false"}">${b.label}</button>`,
					)
					.join("")}
				${n >= 3 ? `<button type="button" data-count-delta="-1" aria-label="One fewer shot">−</button><button type="button" data-count-delta="1" aria-label="One more shot">+</button>` : ""}
			</div>
		</div>`;
}

function renderStepAI() {
	const el = $("stepAI");
	if (draft.expectedShots === 0) {
		el.hidden = true;
		return;
	}
	el.hidden = false;
	const flaws = aiFlawItems(clip);
	const allVoted =
		flaws.length === 0 || flaws.every((p) => Boolean(meta.votes[p.value]));
	const tagHtml =
		flaws.length === 0
			? '<span class="stepTag good">AI saw clean form</span>'
			: allVoted
				? '<span class="stepTag good">All graded</span>'
				: `<span class="stepTag warn">${flaws.filter((p) => !meta.votes[p.value]).length} to grade</span>`;

	let bodyHtml = "";
	if (!clip.ai) {
		bodyHtml = `<div class="aiCleanCard">No AI analysis for this clip — use Step 3 below to check any flaws you spot.</div>`;
	} else if (!flaws.length) {
		bodyHtml = `<div class="aiCleanCard"><b>Our AI didn't flag any form flaws</b> on this clip. If you agree it's clean, check <b>Clean form</b> below — or check any flaw the AI missed!</div>`;
	} else {
		bodyHtml = `<div class="aiList">${flaws
			.map((p) => {
				const tag = taxonomy.flaws.find((t) => t.id === p.value);
				const vote = meta.votes[p.value] ?? null;
				const stateClass =
					vote === "agree"
						? "state-agreed"
						: vote === "disagree"
							? "state-disagreed"
							: "";
				const shotDetail =
					p.shots.length && clip.ai.releases.length > 1
						? ` · Shot ${p.shots.join(", ")}`
						: "";
				return `<div class="aiItem ${p.coach ? "coachPick" : ""} ${stateClass}" data-flaw="${escapeText(p.value)}">
					<div class="aiInfo">
						${p.coach ? '<span class="aiEyebrow">AI Main Coaching Call</span>' : ""}
						<div class="aiTitle">
							<span>${escapeText(p.label)}</span>
							${p.severity ? `<span class="sevBadge ${p.severity === "major" ? "major" : ""}">${escapeText(p.severity)}</span>` : ""}
						</div>
						<div class="aiDesc">${escapeText(tag?.description ?? "")}${p.coach && clip.ai.drill ? ` · Drill: ${escapeText(clip.ai.drill)}` : ""}${escapeText(shotDetail)}</div>
					</div>
					<div class="voteGroup" role="group" aria-label="Do you agree with ${escapeText(p.label)}?">
						<button type="button" class="voteBtn agree" data-vote="agree" aria-pressed="${vote === "agree"}">✓ Agree</button>
						<button type="button" class="voteBtn disagree" data-vote="disagree" aria-pressed="${vote === "disagree"}">✕ Disagree</button>
					</div>
				</div>`;
			})
			.join("")}</div>`;
	}

	const basicsHtml = `
		<div class="aiFooter">
			<div class="aiBasics">
				Shooter: <strong>${draft.handedness === "left" ? "Left-handed" : "Right-handed"}</strong> ·
				Camera: <strong>${escapeText(draft.cameraView)}</strong>
				<button type="button" class="linkBtn" id="toggleBasicsBtn">${meta.editBasics ? "Done" : "Edit"}</button>
			</div>
			${flaws.length ? `<button type="button" class="acceptAllBtn" id="agreeAllAiBtn">✓ Agree with all AI calls</button>` : ""}
		</div>`;

	const editBasicsHtml = meta.editBasics
		? `<div class="inlineFields">
			<div class="fieldRow">
				<span>Shooting hand</span>
				<div class="segments" role="group" aria-label="Shooting hand">
					${["right", "left"]
						.map(
							(v) =>
								`<button type="button" data-basic="handedness" data-value="${v}" aria-pressed="${draft.handedness === v}">${v}</button>`,
						)
						.join("")}
				</div>
			</div>
			<div class="fieldRow">
				<span>Camera angle</span>
				<div class="segments" role="group" aria-label="Camera angle">
					${["side", "front", "angled"]
						.map(
							(v) =>
								`<button type="button" data-basic="cameraView" data-value="${v}" aria-pressed="${draft.cameraView === v}">${v}</button>`,
						)
						.join("")}
				</div>
			</div>
		</div>`
		: "";

	el.innerHTML = `
		<div class="stepHead">
			<span class="${allVoted ? "stepBadge done" : "stepBadge"}">${allVoted ? "✓" : "2"}</span>
			<div class="stepTitleWrap">
				<div class="stepTitleRow">
					<h2>Do you agree with our AI?</h2>
					${tagHtml}
				</div>
				<p class="stepSub">Tap <b>Agree</b> if you see the issue, or <b>Disagree</b> if the AI got it wrong. Your votes automatically sync with the checkboxes below.</p>
			</div>
		</div>
		${bodyHtml}
		${basicsHtml}
		${editBasicsHtml}`;
}

function renderCheckCard(tag, kind = "flaws") {
	const isGood = kind === "good";
	const selected = (isGood ? draft.expectedGood : draft.expectedFlaws).includes(
		tag.id,
	);
	const aiPredicted =
		!isGood && aiFlawItems(clip).some((p) => p.value === tag.id);
	return `<button type="button" role="checkbox" aria-checked="${selected}" aria-pressed="${selected}" class="checkCard ${isGood ? "goodCard" : ""}" data-kind="${kind}" data-tag="${escapeText(tag.id)}">
		<span class="checkSquare" aria-hidden="true">✓</span>
		<span class="checkText">
			<span class="checkTop">
				<span class="checkLabel">${escapeText(tag.label)}</span>
				${aiPredicted ? '<span class="aiPill">AI spotted</span>' : ""}
			</span>
			${tag.description ? `<span class="checkHint">${escapeText(tag.description)}</span>` : ""}
		</span>
	</button>`;
}

function renderStepFlaws() {
	const el = $("stepFlaws");
	if (draft.expectedShots === 0) {
		el.hidden = true;
		return;
	}
	el.hidden = false;

	const aiIds = new Set(aiFlawItems(clip).map((p) => p.value));
	const selectedIds = new Set(draft.expectedFlaws);
	const cleanChecked = meta.cleanMarked && draft.expectedFlaws.length === 0;
	const hasSelection = draft.expectedFlaws.length > 0 || cleanChecked;

	const q = searchQuery.trim().toLowerCase();
	const matchesQuery = (t) =>
		!q ||
		t.label.toLowerCase().includes(q) ||
		(t.description ?? "").toLowerCase().includes(q) ||
		t.id.toLowerCase().includes(q);

	const commonList = taxonomy.flaws.filter(
		(t) => t.common || aiIds.has(t.id) || selectedIds.has(t.id),
	);
	const commonSet = new Set(commonList.map((t) => t.id));
	const extraList = taxonomy.flaws.filter((t) => !commonSet.has(t.id));

	let flawsBodyHtml = "";
	if (q) {
		const hits = taxonomy.flaws.filter(matchesQuery);
		flawsBodyHtml = hits.length
			? `<div class="sectionLabel">Matching flaws (${hits.length})</div><div class="checkGrid">${hits.map((t) => renderCheckCard(t)).join("")}</div>`
			: `<p>No flaws match "${escapeText(searchQuery)}".</p>`;
	} else {
		const extraGroupsHtml = Object.entries(groups)
			.map(([key, name]) => {
				const items = extraList.filter((t) => t.category === key);
				if (!items.length) return "";
				return `<div class="sectionLabel">${name}</div><div class="checkGrid">${items.map((t) => renderCheckCard(t)).join("")}</div>`;
			})
			.join("");
		flawsBodyHtml = `
			<div class="sectionLabel">Most common free-throw flaws</div>
			<div class="checkGrid">${commonList.map((t) => renderCheckCard(t)).join("")}</div>
			<details class="moreDrawer" id="moreFlawsDrawer" ${moreOpen ? "open" : ""}>
				<summary>More specific flaws (${extraList.length})</summary>
				${extraGroupsHtml}
			</details>`;
	}

	const countTag = cleanChecked
		? '<span class="stepTag good">Clean form</span>'
		: draft.expectedFlaws.length
			? `<span class="stepTag good">${draft.expectedFlaws.length} checked</span>`
			: '<span class="stepTag">Check all that apply</span>';

	el.innerHTML = `
		<div class="stepHead">
			<span class="${hasSelection ? "stepBadge done" : "stepBadge"}">${hasSelection ? "✓" : "3"}</span>
			<div class="stepTitleWrap">
				<div class="stepTitleRow">
					<h2>Check every form flaw you see</h2>
					${countTag}
				</div>
				<p class="stepSub">Tick as many boxes as apply. If the shooter's form looks solid, check <b>Clean form</b>.</p>
			</div>
		</div>
		<button type="button" role="checkbox" aria-checked="${cleanChecked}" aria-pressed="${cleanChecked}" id="clean" class="cleanToggle">
			<span class="checkSquare" aria-hidden="true">✓</span>
			<span class="checkText">
				<span class="checkLabel">Clean form — no major flaws</span>
				<span class="checkHint">Good fundamentals; no coaching correction needed on this clip.</span>
			</span>
		</button>
		<div class="searchRow">
			<input
				id="flawSearch"
				class="searchInput"
				type="search"
				value="${escapeText(searchQuery)}"
				placeholder="Search all ${taxonomy.flaws.length} flaws (e.g. guide hand, elbow, lean, fade)…"
				aria-label="Search form flaws"
			/>
		</div>
		${flawsBodyHtml}`;

	const searchEl = $("flawSearch");
	if (searchEl) {
		searchEl.oninput = (e) => {
			searchQuery = e.target.value;
			const pos = searchEl.selectionStart;
			renderStepFlaws();
			const nextSearch = $("flawSearch");
			if (nextSearch) {
				nextSearch.focus();
				nextSearch.setSelectionRange(pos, pos);
			}
		};
	}
	const drawer = $("moreFlawsDrawer");
	if (drawer) {
		drawer.ontoggle = () => {
			moreOpen = drawer.open;
		};
	}
}

function renderStepExtras() {
	const el = $("stepExtras");
	const splitHtml = publicMode
		? ""
		: `<div class="fieldRow" style="margin-bottom:10px">
			<span>Eval split (local admin)</span>
			<div class="segments" role="group" aria-label="Eval split">
				${["dev", "holdout", "negative"]
					.map(
						(v) =>
							`<button type="button" data-split="${v}" aria-pressed="${draft.split === v}">${v}</button>`,
					)
					.join("")}
			</div>
		</div>`;

	const goodHtml =
		draft.expectedShots === 0
			? ""
			: `<details class="moreDrawer" id="goodDrawer" ${goodOpen ? "open" : ""} style="margin-top:0;border-top:0;padding-top:0">
				<summary>Optional: Check mechanics that looked good (${draft.expectedGood.length})</summary>
				<div class="checkGrid">${taxonomy.good.map((t) => renderCheckCard(t, "good")).join("")}</div>
			</details>`;

	el.innerHTML = `
		${splitHtml}
		${goodHtml}
		<label class="notesLabel" for="notes">Optional coach note</label>
		<textarea id="notes" rows="2" placeholder="Anything else worth noting? (e.g. 'Great rhythm, just dropped wrist early')">${escapeText(draft.notes)}</textarea>`;

	const goodDrawer = $("goodDrawer");
	if (goodDrawer) {
		goodDrawer.ontoggle = () => {
			goodOpen = goodDrawer.open;
		};
	}
	$("notes").oninput = (e) => {
		draft.notes = e.target.value;
		markDirty(false);
	};
}

function renderPanel() {
	renderStepOutcome();
	renderStepAI();
	renderStepFlaws();
	renderStepExtras();
	renderActionBar();
}

function markDirty(rerenderPanel = true) {
	drafts.set(clip.id, draft);
	draftMeta.set(clip.id, meta);
	renderQueue();
	if (rerenderPanel) renderPanel();
}

function setCount(n) {
	draft.expectedShots = Math.max(0, n);
	draft.expectedOutcomes = Array.from(
		{ length: draft.expectedShots },
		(_, i) => draft.expectedOutcomes[i] ?? "UNKNOWN",
	);
	shot = Math.max(0, Math.min(shot, Math.max(0, draft.expectedShots - 1)));
	if (draft.expectedShots === 0) {
		clearedTags.delete(draft);
		draft.expectedFlaws = [];
		draft.expectedGood = [];
		meta.outcomeTouched = true;
		meta.cleanMarked = false;
	}
}

function setTag(kind, id, on) {
	clearedTags.delete(draft);
	const tag = taxonomy[kind].find((t) => t.id === id);
	if (!tag) return;
	const field = kind === "good" ? "expectedGood" : "expectedFlaws";
	if (on && draft.expectedShots === 0) setCount(1);
	for (const [group, key] of [
		["good", "expectedGood"],
		["flaws", "expectedFlaws"],
	]) {
		if (!on && field !== key) continue;
		draft[key] = draft[key].filter((other) => {
			const otherTag = taxonomy[group].find((t) => t.id === other);
			return !otherTag.faultIds.some((fault) => tag.faultIds.includes(fault));
		});
	}
	if (on) {
		draft[field].push(id);
		if (kind === "flaws") {
			meta.cleanMarked = false;
			if (aiFlawItems(clip).some((p) => p.value === id)) {
				meta.votes[id] = "agree";
			}
		}
	} else if (kind === "flaws") {
		if (aiFlawItems(clip).some((p) => p.value === id)) {
			meta.votes[id] = "disagree";
		}
	}
}

function agreeAllAI() {
	if (!clip?.ai) return;
	clearedTags.delete(draft);
	const predShots = aiSingleValue(clip, "expectedShots");
	if (typeof predShots === "number" && predShots > 0 && draft.expectedShots === 0) {
		setCount(predShots);
	}
	const predHand = aiSingleValue(clip, "handedness");
	const predView = aiSingleValue(clip, "cameraView");
	if (predHand) draft.handedness = predHand;
	if (predView) draft.cameraView = predView;
	const flaws = aiFlawItems(clip);
	for (const p of flaws) {
		setTag("flaws", p.value, true);
		meta.votes[p.value] = "agree";
	}
	if (!flaws.length) meta.cleanMarked = true;
	markDirty();
	notify(
		flaws.length
			? `Agreed with ${flaws.length} AI call${flaws.length === 1 ? "" : "s"} — check Make/Miss & hit Save`
			: "Marked clean form to match AI",
	);
}

// Event handlers
$("filters").onclick = (e) => {
	if (busy || e.target.tagName !== "BUTTON") return;
	filter = e.target.textContent;
	const list = filtered();
	if (!list.includes(clip) && list.length) select(list[0]);
	else renderQueue();
};
$("queue").onclick = (e) => {
	const row = e.target.closest("[data-index]");
	if (row) select(clips[Number(row.dataset.index)]);
};
$("drawer").onclick = () => $("rail").classList.toggle("open");
$("prev").onclick = () => move(-1);
$("next").onclick = () => move(1);

$("stepOutcome").onclick = (e) => {
	const btn = e.target.closest("button");
	if (!btn || busy) return;
	if (btn.dataset.outcome !== undefined) {
		shot = Number(btn.dataset.outcome);
		draft.expectedOutcomes[shot] = btn.dataset.value;
		meta.outcomeTouched = true;
		markDirty();
	} else if (btn.dataset.countSet !== undefined) {
		setCount(Number(btn.dataset.countSet));
		markDirty();
	} else if (btn.dataset.countDelta !== undefined) {
		setCount(draft.expectedShots + Number(btn.dataset.countDelta));
		markDirty();
	}
};

$("stepAI").onclick = (e) => {
	const btn = e.target.closest("button");
	if (!btn || busy) return;
	if (btn.id === "agreeAllAiBtn") {
		agreeAllAI();
		return;
	}
	if (btn.id === "toggleBasicsBtn") {
		meta.editBasics = !meta.editBasics;
		renderStepAI();
		return;
	}
	if (btn.dataset.basic) {
		draft[btn.dataset.basic] = btn.dataset.value;
		markDirty();
		return;
	}
	if (btn.dataset.vote) {
		const itemEl = btn.closest("[data-flaw]");
		const flawId = itemEl?.dataset.flaw;
		if (!flawId) return;
		const agree = btn.dataset.vote === "agree";
		meta.votes[flawId] = agree ? "agree" : "disagree";
		setTag("flaws", flawId, agree);
		markDirty();
	}
};

$("stepFlaws").onclick = (e) => {
	const btn = e.target.closest("button");
	if (!btn || busy) return;
	if (btn.id === "clean") {
		if (!meta.cleanMarked || draft.expectedFlaws.length) {
			clearedTags.set(draft, [...draft.expectedFlaws]);
			draft.expectedFlaws = [];
			meta.cleanMarked = true;
			for (const p of aiFlawItems(clip)) {
				meta.votes[p.value] = "disagree";
			}
		} else {
			meta.cleanMarked = false;
			for (const id of clearedTags.get(draft) ?? []) setTag("flaws", id, true);
		}
		markDirty();
		return;
	}
	if (btn.dataset.tag) {
		const isChecked = btn.getAttribute("aria-checked") === "true";
		setTag(btn.dataset.kind, btn.dataset.tag, !isChecked);
		markDirty();
	}
};

$("stepExtras").onclick = (e) => {
	const btn = e.target.closest("button");
	if (!btn || busy) return;
	if (btn.dataset.split) {
		draft.split = btn.dataset.split;
		markDirty();
		return;
	}
	if (btn.dataset.tag) {
		const isChecked = btn.getAttribute("aria-checked") === "true";
		setTag(btn.dataset.kind, btn.dataset.tag, !isChecked);
		markDirty();
	}
};

async function save(recheck = false) {
	if (busy || !clip) return;
	if (publicMode && !activeReviewerSlug) {
		openGuideModal(true);
		notify("Please enter your name first so your reviews are saved.");
		return;
	}
	const list = filtered();
	const next = list[list.indexOf(clip) + 1];
	busy = true;
	$("review").inert = true;
	try {
		const payload = {
			...draft,
			reviewStatus: recheck ? "needs_recheck" : "edited",
			...(coachName ? { reviewerName: coachName } : {}),
		};
		let result;
		if (staticMode) {
			const label = buildStaticSavedLabel(payload, clip);
			const nextLabels = { ...labels, [clip.id]: label };
			saveStaticLabels(nextLabels);
			result = {
				label,
				agreement: computeLocalAgreement(nextLabels),
			};
		} else {
			result = await request("/api/labels/" + clip.id, payload);
		}
		labels[clip.id] = result.label;
		drafts.delete(clip.id);
		draftMeta.delete(clip.id);
		showAgreement(result.agreement);
		updateCoachHeader();
		busy = false;
		renderQueue();
		const upcoming = next ?? clips.find((c) => c !== clip && !isLabeled(c));
		const allDone = clips.every(isLabeled);
		if (upcoming && !allDone) {
			select(upcoming);
		} else {
			select(clip);
			if (staticMode && allDone) openExportModal();
		}
		notify(
			recheck
				? "Skipped for later"
				: allDone
					? "🎉 All 32 clips reviewed! Thank you!"
					: "Saved! Moving to next clip…",
		);
	} catch (error) {
		notify(error.message);
	} finally {
		busy = false;
		$("review").inert = false;
	}
}

$("save").onclick = () => save(false);
$("recheck").onclick = () => save(true);
$("sync").onclick = async () => {
	if (busy) return;
	$("sync").disabled = true;
	try {
		const { count } = await request("/api/sync-manifest", {});
		notify(`Synced ${count} reviewed labels into manifest.json.`);
	} catch (error) {
		notify(error.message);
	} finally {
		$("sync").disabled = false;
	}
};

// Guide & Coach Name Modal
function openGuideModal(force = false) {
	$("coachNameInput").value = coachName;
	$("coachNameHint").textContent = publicMode
		? "Enter your name to start — your reviews save automatically under your name."
		: "Leave blank to edit the primary eval file (human-labels.json), or enter a name for a separate coach review.";
	$("guideModal").hidden = false;
	$("guideModal").dataset.forced = force ? "1" : "0";
	setTimeout(() => $("coachNameInput").focus(), 40);
}

function closeGuideModal() {
	if ($("guideModal").dataset.forced === "1" && publicMode && !activeReviewerSlug) {
		return;
	}
	$("guideModal").hidden = true;
}

$("helpBtn").onclick = () => openGuideModal(false);
$("coachBadge").onclick = () => openGuideModal(false);
$("guideModal").onclick = (e) => {
	if (e.target === $("guideModal")) closeGuideModal();
};

$("coachForm").onsubmit = async (e) => {
	e.preventDefault();
	const entered = $("coachNameInput").value.trim();
	if (publicMode && !entered) {
		notify("Please enter your name so we know whose reviews these are.");
		$("coachNameInput").focus();
		return;
	}
	const nextSlug = entered ? slugify(entered) : null;
	const switched = nextSlug !== activeReviewerSlug;
	coachName = entered;
	activeReviewerSlug = nextSlug;
	try {
		if (entered) localStorage.setItem("swish_coach_name", entered);
		else localStorage.removeItem("swish_coach_name");
		localStorage.setItem("swish_guide_seen", "1");
	} catch {}
	$("guideModal").dataset.forced = "0";
	closeGuideModal();
	updateCoachHeader();
	if (switched) {
		drafts.clear();
		draftMeta.clear();
		await bootstrap();
	}
};

window.addEventListener("beforeunload", (e) => {
	if (drafts.size) {
		e.preventDefault();
		e.returnValue = true;
	}
});

// Export / Share Reviews Modal (Static GitHub Pages mode)
function exportFilename() {
	return `coach-review-${activeReviewerSlug || "coach"}.json`;
}

function exportJsonString() {
	return JSON.stringify(labels, null, 2) + "\n";
}

function openExportModal() {
	const done = clips.filter(isLabeled).length;
	$("exportTitle").textContent =
		done === clips.length
			? "🎉 All 32 clips reviewed!"
			: `${done} of ${clips.length} clips reviewed`;
	$("exportSummary").textContent = done
		? `Saved in your browser under "${coachName || "Coach"}". Send your reviews file back via text, email, or download.`
		: "Review at least one clip first, then download or share your results here.";
	const file = new File([exportJsonString()], exportFilename(), {
		type: "application/json",
	});
	const canShareFile = Boolean(
		navigator.canShare && navigator.canShare({ files: [file] }),
	);
	$("nativeShareBtn").hidden = !canShareFile;
	$("downloadJsonBtn").classList.toggle("primaryExportBtn", !canShareFile);
	$("exportModal").hidden = false;
}

function closeExportModal() {
	$("exportModal").hidden = true;
}

$("shareReviewsBtn").onclick = () => openExportModal();
$("closeExportBtn").onclick = () => closeExportModal();
$("exportModal").onclick = (e) => {
	if (e.target === $("exportModal")) closeExportModal();
};
$("downloadJsonBtn").onclick = () => {
	const blob = new Blob([exportJsonString()], { type: "application/json" });
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = exportFilename();
	document.body.append(a);
	a.click();
	a.remove();
	URL.revokeObjectURL(url);
	notify(`Downloaded ${exportFilename()}`);
};
$("nativeShareBtn").onclick = async () => {
	try {
		const file = new File([exportJsonString()], exportFilename(), {
			type: "application/json",
		});
		await navigator.share({
			title: `Swish AI Coach Review — ${coachName || "Coach"}`,
			text: `Free-throw film reviews (${clips.filter(isLabeled).length}/${clips.length} clips)`,
			files: [file],
		});
	} catch (err) {
		if (err?.name !== "AbortError") notify("Share canceled — use Download instead.");
	}
};
$("copyJsonBtn").onclick = async () => {
	try {
		await navigator.clipboard.writeText(exportJsonString());
		notify("Copied reviews JSON to clipboard!");
	} catch {
		notify("Could not copy — tap Download instead.");
	}
};

document.addEventListener("keydown", (e) => {
	if (!$("exportModal").hidden) {
		if (e.key === "Escape") closeExportModal();
		return;
	}
	if (!$("guideModal").hidden) {
		if (e.key === "Escape") closeGuideModal();
		return;
	}
	if (
		busy ||
		!clip ||
		e.altKey ||
		e.metaKey ||
		e.ctrlKey ||
		e.target.matches("textarea, input:not([type=range]), select")
	)
		return;
	const key = e.key.toLowerCase();
	const outcomes = { m: "MAKE", x: "MISS", u: "UNKNOWN" };
	const keys = {
		" ": toggle,
		",": () => step(-1),
		".": () => step(1),
		1: () => setSpeed(0.25),
		2: () => setSpeed(0.5),
		3: () => setSpeed(1),
		a: agreeAllAI,
		c: agreeAllAI,
		enter: () => save(false),
		arrowleft: () => move(-1),
		arrowright: () => move(1),
	};
	if (
		(key === "enter" || key === " ") &&
		e.target.matches("button:focus-visible, summary, a")
	)
		return;
	if (Object.hasOwn(outcomes, key) && draft.expectedShots) {
		draft.expectedOutcomes[shot] = outcomes[key];
		meta.outcomeTouched = true;
		shot = Math.min(shot + 1, draft.expectedShots - 1);
		markDirty();
	} else if (Object.hasOwn(keys, key)) {
		e.preventDefault();
		if (!e.repeat || [",", "."].includes(key)) keys[key]();
	}
});

async function bootstrap() {
	try {
		let data;
		if (staticMode) {
			if (!staticDatasetCache) {
				const res = await fetch("./data/dataset.json");
				if (!res.ok) throw Error("Could not load clips dataset.");
				staticDatasetCache = await res.json();
			}
			const saved = loadStaticLabels();
			data = {
				clips: staticDatasetCache.clips,
				taxonomy: staticDatasetCache.taxonomy,
				labels: saved,
				agreement: computeLocalAgreement(saved),
				publicMode: true,
				reviewers: [],
			};
		} else {
			data = await request("/api/bootstrap");
		}
		clips = data.clips;
		taxonomy = data.taxonomy;
		labels = data.labels;
		publicMode = Boolean(data.publicMode);
		reviewers = data.reviewers ?? [];
		document.body.classList.toggle("publicMode", publicMode);
		updateCoachHeader();
		renderReviewerBar();
		showAgreement(data.agreement);
		select(clips.find((c) => !isLabeled(c)) ?? clips[0]);
	} catch (error) {
		$("title").textContent = error.message;
	}
}

// Initialize coach name from URL (?coach=...) or localStorage
const urlCoach = new URLSearchParams(location.search).get("coach")?.trim();
let storedCoach = "";
let seenGuide = false;
try {
	storedCoach = localStorage.getItem("swish_coach_name") ?? "";
	seenGuide = localStorage.getItem("swish_guide_seen") === "1";
} catch {}
coachName = urlCoach || storedCoach;
activeReviewerSlug = coachName ? slugify(coachName) : null;
updateCoachHeader();

await bootstrap();
if ((publicMode && !activeReviewerSlug) || (!publicMode && !seenGuide)) {
	openGuideModal(publicMode && !activeReviewerSlug);
}
