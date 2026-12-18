const $ = (selector) => document.querySelector(selector);
const video = $("video");
const canvas = $("canvas");
const ctx = canvas.getContext("2d");
const seek = $("#seek");
let clip,
	pose,
	speed = 1;
let overlay = false;

const bones = [
	["neck", "nose"],
	["leftShoulder", "rightShoulder"],
	["leftHip", "rightHip"],
	...["left", "right"].flatMap((side) =>
		[
			["Shoulder", "Elbow"],
			["Elbow", "Wrist"],
			["Shoulder", "Hip"],
			["Hip", "Knee"],
			["Knee", "Ankle"],
		].map((pair) => pair.map((j) => side + j)),
	),
];

function drawPose(t) {
	if (!pose || !overlay) return;
	ctx.clearRect(0, 0, canvas.width, canvas.height);
	const index = pose.frameTimes
		? pose.frameTimes.findLastIndex((time) => time <= t + 0.001)
		: Math.round(t * pose.fps);
	const frame = pose.framesByIndex.get(index);
	for (const { joints } of frame?.people ?? []) {
		for (const [from, to] of bones) {
			const a = joints[from],
				b = joints[to];
			if (!a || !b || a[2] < 0.15 || b[2] < 0.15) continue;
			ctx.beginPath();
			ctx.moveTo(a[0], a[1]);
			ctx.lineTo(b[0], b[1]);
			ctx.lineWidth = 2.2;
			ctx.strokeStyle = from.startsWith("left") ? "#55f2dd" : "#ff903d";
			ctx.stroke();
			for (const [x, y] of [a, b]) {
				ctx.beginPath();
				ctx.arc(x, y, 2.3, 0, Math.PI * 2);
				ctx.fillStyle = "white";
				ctx.fill();
			}
		}
	}
}

async function loadPose() {
	canvas.hidden = !overlay || !pose;
	if (!overlay || !clip) return;
	if (pose) {
		drawPose(video.currentTime);
		return;
	}
	const source = clip;
	try {
		const response = await fetch(source.poseUrl ?? "/api/pose/" + source.id);
		if (!response.ok) throw Error();
		const data = await response.json();
		if (source !== clip) return;
		pose = data;
		pose.framesByIndex = new Map(
			data.poses.map((frame) => [frame.frame, frame]),
		);
		canvas.width = pose.width;
		canvas.height = pose.height;
		canvas.hidden = !overlay;
		drawPose(video.currentTime);
	} catch {
		if (source === clip)
			$("#videoError").textContent = "Pose unavailable for this clip.";
	}
}

$("#pose").onclick = () => {
	overlay = !overlay;
	$("#pose").setAttribute("aria-pressed", overlay);
	$("#videoError").textContent = "";
	loadPose();
};

function update(t = video.currentTime) {
	seek.value = t;
	seek.style.setProperty("--played", (100 * t) / seek.max + "%");
	$("#time").textContent =
		t.toFixed(2) + " / " + Number(seek.max).toFixed(2) + "s";
	drawPose(t);
}

if (video.requestVideoFrameCallback) {
	video.requestVideoFrameCallback(function frame(_, info) {
		update(info.mediaTime);
		video.requestVideoFrameCallback(frame);
	});
} else video.ontimeupdate = () => update();
video.onseeked = () => update();
video.onloadedmetadata = () => {
	seek.max = video.duration;
	setSpeed(speed);
	update();
};
video.onerror = () => {
	$("#videoError").textContent = "Video unavailable. Check the MP4 file.";
};
video.onplay = () => {
	$("#play").textContent = "Ⅱ";
};
video.onpause = () => {
	$("#play").textContent = "▶";
};
seek.oninput = () => {
	video.currentTime = Number(seek.value);
};

function jump(t) {
	video.pause();
	video.currentTime = Math.max(
		0,
		Math.min(t, video.duration || clip.durationSec),
	);
}

export function toggle() {
	if (video.paused) video.play().catch(() => {});
	else video.pause();
}
export function step(delta) {
	jump(video.currentTime + delta / clip.fps);
}
export function setSpeed(value) {
	speed = video.playbackRate = value;
	for (const el of document.querySelectorAll("[data-rate]"))
		el.setAttribute("aria-pressed", Number(el.dataset.rate) === speed);
}
$("#rates").onclick = (event) => {
	if (event.target.dataset.rate) setSpeed(Number(event.target.dataset.rate));
};
$("#back").onclick = () => step(-1);
$("#forward").onclick = () => step(1);
$("#play").onclick = video.onclick = toggle;

export function loadVideo(source, onRelease) {
	clip = source;
	pose = null;
	canvas.hidden = true;
	$("#videoError").textContent = "";
	video.src = clip.videoUrl ?? "/api/video/" + clip.id;
	video.play().catch(() => {});
	seek.max = clip.durationSec;
	update(0);
	loadPose();
	$("#marks").replaceChildren();
	$("#releases").textContent = clip.ai?.releases.length
		? "AI RELEASE"
		: "NO RELEASE MARKERS";
	clip.ai?.releases.forEach((t, i) => {
		const button = document.createElement("button");
		button.textContent = `#${i + 1} · ${t.toFixed(2)}s`;
		button.onclick = () => {
			jump(t);
			onRelease(i);
		};
		$("#releases").append(button);
		const marker = document.createElement("button");
		marker.title = "Release " + button.textContent;
		marker.style.left = (100 * t) / clip.durationSec + "%";
		marker.onclick = button.onclick;
		$("#marks").append(marker);
	});
}
