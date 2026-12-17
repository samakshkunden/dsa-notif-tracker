(() => {
  "use strict";

  const STORAGE_KEY = "sam_dsa_lockin_v1";
  const DAILY_CAP_MINUTES = 120;
  const DAYS_PER_SPRINT = 7;
  const REVISION_INTERVALS = [1, 3, 7, 14];

  const DEFAULT_REMINDERS = {
    enabled: false,
    tiers: [
      { id: "afternoon", label: "Gentle Afternoon Nudge", time: "16:00", enabled: true, msg: "Sam, 2h DSA window is open. Knock out 1 Step task before dinner!" },
      { id: "evening", label: "Evening Streak Check", time: "20:30", enabled: true, msg: "Streak check! Log your progress or run a quick 25m sprint." },
      { id: "rescue", label: "Late-Night Streak Rescue", time: "22:45", enabled: true, msg: "⚠️ Don't lose your Sam DSA Lockin streak! Even 15m keeps the chain alive." }
    ]
  };

  // ---------- Utility Helpers ----------
  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function todayIsoDate() {
    const d = new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  }

  function addDaysToIso(isoDate, offsetDays) {
    const [y, m, d] = isoDate.split("-").map(Number);
    const dt = new Date(y, m - 1, d + offsetDays);
    const yyyy = dt.getFullYear();
    const mm = String(dt.getMonth() + 1).padStart(2, "0");
    const dd = String(dt.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  }

  function formatShortDate(isoDate) {
    const [y, m, d] = isoDate.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
  }

  function formatMinutesHuman(mins) {
    const m = Math.max(0, Math.round(mins));
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    const rem = m % 60;
    return rem === 0 ? `${h}h 0m` : `${h}h ${rem}m`;
  }

  function formatClock(totalSeconds) {
    const s = Math.max(0, Math.floor(totalSeconds));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    const mm = String(mins).padStart(2, "0");
    const ss = String(secs).padStart(2, "0");
    return hrs > 0 ? `${String(hrs).padStart(2, "0")}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function formatClockHMS(totalSeconds) {
    const s = Math.max(0, Math.floor(totalSeconds));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }

  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  // ---------- Greedy 120m Hard-Cap Scheduler & Dynamic Rollover Engine ----------

  function splitOversizedTasks(tasksQueue) {
    const result = [];
    for (const task of tasksQueue) {
      if (task.estimatedMinutes <= DAILY_CAP_MINUTES) {
        result.push(task);
        continue;
      }
      // Auto-split any task > 120m into <= 120m chunks so the hard cap is never violated
      let remaining = task.estimatedMinutes;
      let part = 1;
      const totalParts = Math.ceil(remaining / DAILY_CAP_MINUTES);
      while (remaining > 0) {
        const chunkMin = Math.min(DAILY_CAP_MINUTES, remaining);
        result.push({
          ...task,
          id: `${task.id}-p${part}`,
          baseId: task.baseId || task.id,
          title: `${task.title.replace(/\s*\(Part \d+\/\d+\)$/, "")} (Part ${part}/${totalParts})`,
          estimatedMinutes: chunkMin
        });
        remaining -= chunkMin;
        part += 1;
      }
    }
    return result;
  }

  function buildInitialDays(tasks) {
    const normalized = splitOversizedTasks(tasks.map((t, idx) => ({
      ...t,
      orderIndex: idx,
      completed: false,
      starred: false,
      actualMinutes: 0,
      revisionStage: 0,
      nextReviewDay: null,
      lastRevisedDay: null
    })));

    const days = [];
    let currentDayTasks = [];
    let used = 0;

    for (const task of normalized) {
      if (used + task.estimatedMinutes <= DAILY_CAP_MINUTES) {
        currentDayTasks.push(task.id);
        used += task.estimatedMinutes;
      } else {
        days.push({
          dayNumber: days.length + 1,
          taskIds: currentDayTasks,
          actualMinutesLogged: null,
          ended: false
        });
        currentDayTasks = [task.id];
        used = task.estimatedMinutes;
      }
    }
    if (currentDayTasks.length > 0) {
      days.push({
        dayNumber: days.length + 1,
        taskIds: currentDayTasks,
        actualMinutesLogged: null,
        ended: false
      });
    }

    const taskMap = {};
    for (const t of normalized) taskMap[t.id] = t;
    return { taskMap, days };
  }

  /**
   * Core Dynamic Rollover & 120m Hard-Cap Reflow Algorithm:
   * 1. Completed tasks on every day stay locked to their respective day.
   * 2. On targetDayNumber (and any earlier unended day if triggered on targetDayNumber),
   *    uncompleted tasks are collected in order and placed at the FRONT of the uncompleted queue.
   * 3. Future days' uncompleted tasks follow in strict Striver A2Z order (by orderIndex).
   * 4. Greedy sequential packing refills days >= targetDayNumber + 1 (or targetDayNumber if re-syncing)
   *    without ever letting sum(estimatedMinutes) exceed 120m.
   */
  function reflowSchedule(state, targetDayNumber, options = {}) {
    const {
      keepUncompletedOnTarget = false,
      actualMinutesInput = null,
      markDayEnded = true
    } = options;

    const prevTotalDays = state.days.length;
    const prevTaskMap = state.taskMap;

    // 1. Update target day's logged minutes if ending day
    const targetDayObj = state.days.find(d => d.dayNumber === targetDayNumber);
    if (targetDayObj && actualMinutesInput !== null) {
      targetDayObj.actualMinutesLogged = Math.max(0, Math.min(120, Math.round(actualMinutesInput)));
      if (markDayEnded) targetDayObj.ended = true;
    }

    // 2. Partition tasks: locked completed tasks stay per day; uncompleted tasks split into
    //    front-rolled (from targetDayNumber) and remaining uncompleted in strict A2Z order.
    const lockedByDay = new Map();
    const frontQueue = [];
    const futureQueue = [];
    const seenIds = new Set();

    const startPackingDay = keepUncompletedOnTarget ? targetDayNumber : targetDayNumber + 1;

    for (const day of state.days) {
      const locked = [];
      for (const tid of day.taskIds) {
        const task = prevTaskMap[tid];
        if (!task) continue;
        seenIds.add(tid);

        if (task.completed || day.dayNumber < startPackingDay) {
          // Tasks on days before startPackingDay that are completed stay locked.
          // If day.dayNumber === targetDayNumber and !keepUncompletedOnTarget, uncompleted tasks roll!
          if (!task.completed && day.dayNumber === targetDayNumber && !keepUncompletedOnTarget) {
            frontQueue.push(task);
          } else if (!task.completed && day.dayNumber < startPackingDay) {
            // Uncompleted tasks from earlier days also roll forward cleanly
            frontQueue.push(task);
          } else {
            locked.push(task);
          }
        } else {
          futureQueue.push(task);
        }
      }
      lockedByDay.set(day.dayNumber, locked);
    }

    // Include any tasks in taskMap that weren't in days (safety net)
    for (const task of Object.values(prevTaskMap)) {
      if (!seenIds.has(task.id) && !task.completed) {
        futureQueue.push(task);
      }
    }

    frontQueue.sort((a, b) => a.orderIndex - b.orderIndex);
    futureQueue.sort((a, b) => a.orderIndex - b.orderIndex);

    // Combine and guard against >120m tasks
    const combinedQueue = splitOversizedTasks([...frontQueue, ...futureQueue]);
    // Refresh taskMap in case a task got split
    for (const t of combinedQueue) {
      prevTaskMap[t.id] = t;
    }

    const rolledCount = frontQueue.length;

    // 3. Reconstruct days 1..N greedily with 120m hard cap
    const newDays = [];
    let dayNum = 1;

    const hasRemainingCompletedAfter = (dNum) => {
      for (const [k, list] of lockedByDay.entries()) {
        if (k >= dNum && list.length > 0) return true;
      }
      return false;
    };

    const existingDayMeta = new Map(state.days.map(d => [d.dayNumber, d]));

    while (combinedQueue.length > 0 || hasRemainingCompletedAfter(dayNum) || dayNum <= targetDayNumber) {
      const oldMeta = existingDayMeta.get(dayNum);
      const locked = lockedByDay.get(dayNum) || [];
      let usedMinutes = locked.reduce((sum, t) => sum + t.estimatedMinutes, 0);
      const dayTaskIds = locked.map(t => t.id);

      if (dayNum >= startPackingDay) {
        while (combinedQueue.length > 0) {
          const nextTask = combinedQueue[0];
          if (usedMinutes + nextTask.estimatedMinutes <= DAILY_CAP_MINUTES) {
            usedMinutes += nextTask.estimatedMinutes;
            dayTaskIds.push(nextTask.id);
            combinedQueue.shift();
          } else {
            // Hard Cap enforced: leave remaining buffer empty and push task to next day
            break;
          }
        }
      }

      newDays.push({
        dayNumber: dayNum,
        taskIds: dayTaskIds,
        actualMinutesLogged: oldMeta ? oldMeta.actualMinutesLogged : null,
        ended: oldMeta ? oldMeta.ended : false
      });

      dayNum += 1;
      if (dayNum > 365) break; // Safety cap
    }

    // Trim trailing completely empty future days beyond targetDayNumber
    while (
      newDays.length > targetDayNumber &&
      newDays[newDays.length - 1].taskIds.length === 0 &&
      !newDays[newDays.length - 1].ended
    ) {
      newDays.pop();
    }

    state.days = newDays;
    const newTotalDays = newDays.length;
    const dayShift = newTotalDays - prevTotalDays;

    return {
      rolledCount,
      dayShift,
      prevTotalDays,
      newTotalDays
    };
  }

  // ---------- Default / Demo State Builders ----------
  function createFreshState() {
    const { taskMap, days } = buildInitialDays(window.A2Z_SHEET_TASKS);
    return {
      version: 1,
      startDateIso: todayIsoDate(),
      currentView: "sprints",
      sprintFilterTab: "current", // current | upcoming | completed
      selectedSprintNumber: 1,
      activeDayNumber: 1,
      sheetStepFilter: "all",
      sheetSearch: "",
      taskMap,
      days,
      dailyTimerLogs: {}, // { [dayNumber]: minutesFloat }
      timer: {
        running: false,
        startedAt: null,
        accumulatedSec: 0,
        targetDayNumber: 1,
        targetTaskId: null
      },
      sprintReflections: {}, // { [sprintNum]: { notes: "", checks: {} } }
      reminders: deepClone(DEFAULT_REMINDERS),
      undoSnapshot: null,
      lastActivityIso: null,
      streakDays: 0
    };
  }

  function createDemoState() {
    const st = createFreshState();
    st.startDateIso = addDaysToIso(todayIsoDate(), -3); // Started 3 days ago -> Today is Day 4
    st.activeDayNumber = 4;

    // Simulate Day 1 (110m logged, all tasks completed)
    if (st.days[0]) {
      st.days[0].ended = true;
      st.days[0].actualMinutesLogged = 110;
      st.dailyTimerLogs[1] = 110;
      st.days[0].taskIds.forEach((tid, idx) => {
        const t = st.taskMap[tid];
        if (t) {
          t.completed = true;
          t.actualMinutes = Math.max(15, t.estimatedMinutes - (idx % 2 === 0 ? 5 : 0));
        }
      });
    }

    // Simulate Day 2 (90m logged, partial completion + starred 1 for revision)
    if (st.days[1]) {
      st.days[1].ended = true;
      st.days[1].actualMinutesLogged = 90;
      st.dailyTimerLogs[2] = 90;
      st.days[1].taskIds.forEach((tid, idx) => {
        const t = st.taskMap[tid];
        if (!t) return;
        if (idx < st.days[1].taskIds.length - 1) {
          t.completed = true;
          t.actualMinutes = t.estimatedMinutes;
        }
        if (idx === 1) {
          t.starred = true;
          t.revisionStage = 0;
          t.nextReviewDay = 4; // Due today!
        }
      });
      reflowSchedule(st, 2, { actualMinutesInput: 90, markDayEnded: true });
    }

    // Simulate Day 3 (65m logged, 2 tasks done, 1 starred)
    if (st.days[2]) {
      st.days[2].taskIds.forEach((tid, idx) => {
        const t = st.taskMap[tid];
        if (!t) return;
        if (idx < 2) {
          t.completed = true;
          t.actualMinutes = 30;
        }
        if (idx === 0) {
          t.starred = true;
          t.revisionStage = 0;
          t.nextReviewDay = 4;
        }
      });
      st.dailyTimerLogs[3] = 65;
      reflowSchedule(st, 3, { actualMinutesInput: 65, markDayEnded: true });
    }

    st.streakDays = 3;
    st.lastActivityIso = todayIsoDate();
    st.timer.targetDayNumber = 4;
    st.sprintReflections[1] = {
      notes: "Recursion tree tracing clicked on Day 3. Need to keep Day 4 strictly within 2h.",
      checks: { 0: true }
    };
    return st;
  }

  // ---------- State Persistence & Streak Logic ----------
  let state = loadState();
  let timerInterval = null;
  let reminderCheckInterval = null;
  const firedReminderKeys = new Set();

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return createFreshState();
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.taskMap || !Array.isArray(parsed.days)) {
        return createFreshState();
      }
      if (!parsed.reminders) parsed.reminders = deepClone(DEFAULT_REMINDERS);
      if (!parsed.dailyTimerLogs) parsed.dailyTimerLogs = {};
      if (!parsed.sprintReflections) parsed.sprintReflections = {};
      if (!parsed.timer) {
        parsed.timer = { running: false, startedAt: null, accumulatedSec: 0, targetDayNumber: 1, targetTaskId: null };
      }
      return parsed;
    } catch {
      return createFreshState();
    }
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
      console.warn("Could not save to localStorage:", e);
    }
  }

  function getActiveDayNumber() {
    // Active "Today" is the earliest unended day, or at least activeDayNumber
    const firstUnended = state.days.find(d => !d.ended);
    return firstUnended ? firstUnended.dayNumber : state.days.length;
  }

  function getDayDateIso(dayNumber) {
    return addDaysToIso(state.startDateIso, dayNumber - 1);
  }

  function getTotalSprints() {
    return Math.max(1, Math.ceil(state.days.length / DAYS_PER_SPRINT));
  }

  function getSprintDays(sprintNum) {
    const startDay = (sprintNum - 1) * DAYS_PER_SPRINT + 1;
    const endDay = startDay + DAYS_PER_SPRINT - 1;
    return state.days.filter(d => d.dayNumber >= startDay && d.dayNumber <= endDay);
  }

  function getSprintForDay(dayNumber) {
    return Math.ceil(dayNumber / DAYS_PER_SPRINT);
  }

  function computeDayStats(day) {
    const tasks = day.taskIds.map(id => state.taskMap[id]).filter(Boolean);
    const allocatedMinutes = tasks.reduce((s, t) => s + t.estimatedMinutes, 0);
    const completedCount = tasks.filter(t => t.completed).length;
    const completedEstMinutes = tasks.filter(t => t.completed).reduce((s, t) => s + t.estimatedMinutes, 0);
    const timerMinutes = Math.round(state.dailyTimerLogs[day.dayNumber] || 0);
    const actualMinutes = day.actualMinutesLogged !== null ? day.actualMinutesLogged : timerMinutes;
    return {
      tasks,
      allocatedMinutes,
      completedCount,
      totalCount: tasks.length,
      completedEstMinutes,
      timerMinutes,
      actualMinutes
    };
  }

  function computeStreak() {
    let streak = 0;
    const todayNum = getActiveDayNumber();
    // Walk backwards from todayNum through days that have activity (completed task or logged time)
    for (let dNum = todayNum; dNum >= 1; dNum--) {
      const day = state.days.find(d => d.dayNumber === dNum);
      if (!day) break;
      const stats = computeDayStats(day);
      const hasActivity = stats.completedCount > 0 || stats.actualMinutes > 0 || day.ended;
      if (hasActivity) {
        streak += 1;
      } else if (dNum === todayNum) {
        // Today hasn't started yet; keep checking yesterday
        continue;
      } else {
        break;
      }
    }
    state.streakDays = streak;
    return streak;
  }

  // ---------- Toast & Confirm Dialogs ----------
  function showToast(title, msg, tone = "blue", duration = 5000) {
    const container = document.getElementById("toast-container");
    const el = document.createElement("div");
    el.className = `toast ${tone}`;
    el.innerHTML = `
      <div>
        <div class="toast-title">${escapeHtml(title)}</div>
        <div class="toast-msg">${escapeHtml(msg)}</div>
      </div>
      <button class="icon-btn" style="width:26px;height:26px;flex-shrink:0" aria-label="Dismiss">&times;</button>
    `;
    el.querySelector("button").addEventListener("click", () => el.remove());
    container.appendChild(el);
    setTimeout(() => {
      if (el.parentNode) el.remove();
    }, duration);
  }

  let confirmCallback = null;
  function openConfirmModal(title, message, okLabel, onConfirm) {
    document.getElementById("confirm-modal-title").textContent = title;
    document.getElementById("confirm-modal-message").textContent = message;
    document.getElementById("confirm-ok-btn").textContent = okLabel || "Confirm";
    confirmCallback = onConfirm;
    document.getElementById("confirm-modal").classList.remove("hidden");
  }

  function closeModal(id) {
    document.getElementById(id).classList.add("hidden");
  }

  // ---------- Live Study Timer Engine ----------
  function getCurrentTimerSeconds() {
    let sec = state.timer.accumulatedSec || 0;
    if (state.timer.running && state.timer.startedAt) {
      sec += Math.floor((Date.now() - state.timer.startedAt) / 1000);
    }
    return Math.max(0, sec);
  }

  function toggleTimer() {
    if (state.timer.running) {
      state.timer.accumulatedSec = getCurrentTimerSeconds();
      state.timer.running = false;
      state.timer.startedAt = null;
    } else {
      state.timer.running = true;
      state.timer.startedAt = Date.now();
    }
    saveState();
    syncTimerUI();
  }

  function resetTimer() {
    state.timer.running = false;
    state.timer.startedAt = null;
    state.timer.accumulatedSec = 0;
    saveState();
    syncTimerUI();
  }

  function addTimerMinutes(mins) {
    state.timer.accumulatedSec = getCurrentTimerSeconds() + mins * 60;
    if (state.timer.running) state.timer.startedAt = Date.now();
    saveState();
    syncTimerUI();
    showToast("Timer Updated", `Added +${mins}m to active session.`, "blue", 2500);
  }

  function logTimerToDay() {
    const secs = getCurrentTimerSeconds();
    const mins = Math.max(1, Math.round(secs / 60));
    if (secs < 10) {
      showToast("Timer Empty", "Run the timer or tap +15m before logging.", "amber", 3000);
      return;
    }
    const dayNum = Number(state.timer.targetDayNumber) || getActiveDayNumber();
    state.dailyTimerLogs[dayNum] = (state.dailyTimerLogs[dayNum] || 0) + mins;

    if (state.timer.targetTaskId && state.taskMap[state.timer.targetTaskId]) {
      const task = state.taskMap[state.timer.targetTaskId];
      task.actualMinutes = (task.actualMinutes || 0) + mins;
    }

    resetTimer();
    computeStreak();
    saveState();
    renderAll();
    showToast("Study Time Logged", `Saved +${mins}m to Day ${dayNum}.`, "emerald");
  }

  function syncTimerUI() {
    const secs = getCurrentTimerSeconds();
    const pill = document.getElementById("topbar-timer-pill");
    const display = document.getElementById("topbar-timer-display");
    const bigClock = document.getElementById("timer-big-clock");
    const rpClock = document.getElementById("rp-timer-clock");
    const toggleBtn = document.getElementById("timer-start-pause-btn");
    const rpToggleBtn = document.getElementById("rp-timer-toggle");

    if (state.timer.running) pill.classList.add("running");
    else pill.classList.remove("running");

    display.textContent = formatClock(secs);
    if (bigClock) bigClock.textContent = formatClockHMS(secs);
    if (rpClock) rpClock.textContent = formatClock(secs);
    if (toggleBtn) toggleBtn.textContent = state.timer.running ? "Pause" : "Start";
    if (rpToggleBtn) rpToggleBtn.textContent = state.timer.running ? "Pause" : "Start";
  }

  function populateTimerSelectors() {
    const daySel = document.getElementById("timer-day-select");
    const taskSel = document.getElementById("timer-task-select");
    if (!daySel || !taskSel) return;

    const activeDay = getActiveDayNumber();
    if (!state.timer.targetDayNumber) state.timer.targetDayNumber = activeDay;

    daySel.innerHTML = state.days.slice(0, Math.min(state.days.length, activeDay + 14)).map(d =>
      `<option value="${d.dayNumber}" ${d.dayNumber === state.timer.targetDayNumber ? "selected" : ""}>Day ${d.dayNumber} (${formatShortDate(getDayDateIso(d.dayNumber))})</option>`
    ).join("");

    const selectedDay = state.days.find(d => d.dayNumber === Number(state.timer.targetDayNumber));
    const tasks = selectedDay ? selectedDay.taskIds.map(id => state.taskMap[id]).filter(Boolean) : [];
    taskSel.innerHTML = `<option value="">General Day Study</option>` + tasks.map(t =>
      `<option value="${escapeHtml(t.id)}" ${t.id === state.timer.targetTaskId ? "selected" : ""}>${escapeHtml(t.title)}</option>`
    ).join("");
  }

  // ---------- Task Actions ----------
  function toggleTaskCompleted(taskId) {
    const task = state.taskMap[taskId];
    if (!task) return;
    task.completed = !task.completed;
    if (task.completed && !task.actualMinutes) {
      task.actualMinutes = task.estimatedMinutes;
    }
    state.lastActivityIso = todayIsoDate();
    computeStreak();
    saveState();
    renderAll();
  }

  function toggleTaskStar(taskId) {
    const task = state.taskMap[taskId];
    if (!task) return;
    task.starred = !task.starred;
    const todayNum = getActiveDayNumber();
    if (task.starred) {
      task.revisionStage = 0;
      task.nextReviewDay = todayNum + REVISION_INTERVALS[0];
      showToast("Added to Revision List", `${task.title} scheduled for review on Day ${task.nextReviewDay}.`, "amber", 3200);
    } else {
      task.nextReviewDay = null;
    }
    saveState();
    renderAll();
  }

  function markTaskRevised(taskId) {
    const task = state.taskMap[taskId];
    if (!task) return;
    const todayNum = getActiveDayNumber();
    const nextStage = Math.min(REVISION_INTERVALS.length - 1, (task.revisionStage || 0) + 1);
    const interval = REVISION_INTERVALS[nextStage];
    task.revisionStage = nextStage;
    task.lastRevisedDay = todayNum;
    task.nextReviewDay = todayNum + interval;
    saveState();
    renderAll();
    showToast("Marked Revised", `Next spaced review for "${task.title}" in ${interval} days (Day ${task.nextReviewDay}).`, "emerald");
  }

  function updateTaskActualMinutes(taskId) {
    const task = state.taskMap[taskId];
    if (!task) return;
    const input = window.prompt(`Log actual minutes spent on "${task.title}" (Estimated: ${task.estimatedMinutes}m):`, String(task.actualMinutes || task.estimatedMinutes));
    if (input === null) return;
    const val = Math.max(0, Math.min(300, Math.round(Number(input) || 0)));
    task.actualMinutes = val;
    saveState();
    renderAll();
  }

  function moveTaskToDay(taskId, targetDayNum, allowOverride = false) {
    const task = state.taskMap[taskId];
    const targetDay = state.days.find(d => d.dayNumber === targetDayNum);
    if (!task || !targetDay) return;
    if (targetDay.taskIds.includes(taskId)) {
      showToast("Already Scheduled", `Task is already on Day ${targetDayNum}.`, "blue");
      return;
    }

    const stats = computeDayStats(targetDay);
    const newTotal = stats.allocatedMinutes + task.estimatedMinutes;

    if (newTotal > DAILY_CAP_MINUTES && !allowOverride) {
      openConfirmModal(
        "2-Hour Daily Cap Warning",
        `Adding "${task.title}" (${task.estimatedMinutes}m) puts Day ${targetDayNum} at ${newTotal}m / ${DAILY_CAP_MINUTES}m (+${newTotal - DAILY_CAP_MINUTES}m over your strict 2h cap). Override cap for Day ${targetDayNum}?`,
        "Override 2h Cap",
        () => moveTaskToDay(taskId, targetDayNum, true)
      );
      return;
    }

    // Remove from previous day
    for (const d of state.days) {
      d.taskIds = d.taskIds.filter(id => id !== taskId);
    }
    targetDay.taskIds.push(taskId);
    saveState();
    renderAll();
    showToast("Task Moved", `Moved "${task.title}" to Day ${targetDayNum} (${newTotal}m allocated).`, newTotal > DAILY_CAP_MINUTES ? "amber" : "emerald");
  }

  // ---------- End Day / Dynamic Rollover Trigger ----------
  function handleEndDayRollover(dayNumber, rawMinutes) {
    const parsedMin = Number(rawMinutes);
    if (Number.isNaN(parsedMin) || parsedMin < 0 || parsedMin > 120) {
      showToast("Invalid Minutes", "Enter actual study time between 0 and 120 minutes.", "amber");
      return;
    }

    // Save undo snapshot before mutating schedule
    state.undoSnapshot = {
      days: deepClone(state.days),
      taskMap: deepClone(state.taskMap),
      activeDayNumber: state.activeDayNumber,
      streakDays: state.streakDays,
      label: `Day ${dayNumber} rollover (${parsedMin}m)`
    };

    const result = reflowSchedule(state, dayNumber, {
      actualMinutesInput: parsedMin,
      markDayEnded: true,
      keepUncompletedOnTarget: false
    });

    state.activeDayNumber = getActiveDayNumber();
    state.timer.targetDayNumber = state.activeDayNumber;
    computeStreak();
    saveState();
    renderAll();

    const shiftText = result.dayShift > 0
      ? `Roadmap end shifted by +${result.dayShift} day${result.dayShift > 1 ? "s" : ""}`
      : result.dayShift < 0
        ? `Roadmap pulled forward by ${Math.abs(result.dayShift)} day${Math.abs(result.dayShift) > 1 ? "s" : ""}`
        : "Roadmap end unchanged";

    const rollText = result.rolledCount > 0
      ? `${result.rolledCount} uncompleted task${result.rolledCount > 1 ? "s" : ""} rolled to Day ${dayNumber + 1}`
      : "All tasks completed today";

    showToast(
      `Day ${dayNumber} Logged (${parsedMin}m)`,
      `${rollText}; ${shiftText} (no day exceeds 2h).`,
      result.rolledCount > 0 ? "blue" : "emerald",
      6500
    );
  }

  function handleUndoRollover() {
    if (!state.undoSnapshot) {
      // Fallback: re-sync schedule cleanly across all uncompleted tasks from active day
      const activeDay = getActiveDayNumber();
      reflowSchedule(state, activeDay, { keepUncompletedOnTarget: true, markDayEnded: false });
      saveState();
      renderAll();
      showToast("Schedule Re-synced", "Re-packed all uncompleted tasks cleanly under the 120m daily cap.", "blue");
      return;
    }

    const snap = state.undoSnapshot;
    state.days = snap.days;
    state.taskMap = snap.taskMap;
    state.activeDayNumber = snap.activeDayNumber;
    state.streakDays = snap.streakDays;
    state.undoSnapshot = null;
    computeStreak();
    saveState();
    renderAll();
    showToast("Rollover Undone", `Restored schedule prior to ${snap.label}.`, "amber");
  }

  function handleResyncSchedule() {
    state.undoSnapshot = {
      days: deepClone(state.days),
      taskMap: deepClone(state.taskMap),
      activeDayNumber: state.activeDayNumber,
      streakDays: state.streakDays,
      label: "Manual Schedule Re-sync"
    };
    const activeDay = getActiveDayNumber();
    const res = reflowSchedule(state, activeDay, { keepUncompletedOnTarget: true, markDayEnded: false });
    saveState();
    renderAll();
    showToast(
      "Schedule Re-synced",
      `Packed remaining Striver A2Z tasks across ${res.newTotalDays} days (strict <=120m/day).`,
      "emerald"
    );
  }

  // ---------- Rendering: Navigation, Sidebar, Right Panel ----------
  function renderSidebarAndChrome() {
    const allTasks = Object.values(state.taskMap);
    const completedTasks = allTasks.filter(t => t.completed).length;
    const totalTasks = allTasks.length;
    const pct = totalTasks ? Math.round((completedTasks / totalTasks) * 100) : 0;

    const activeDay = getActiveDayNumber();
    const activeSprint = getSprintForDay(activeDay);
    const starredDue = allTasks.filter(t => t.starred && (t.nextReviewDay === null || t.nextReviewDay <= activeDay)).length;
    const totalStarred = allTasks.filter(t => t.starred).length;

    document.getElementById("nav-sprint-badge").textContent = `S${activeSprint}`;
    document.getElementById("nav-sheet-badge").textContent = `${pct}%`;
    document.getElementById("nav-revision-badge").textContent = String(totalStarred);

    document.getElementById("sidebar-mastery-text").textContent = `${completedTasks} / ${totalTasks}`;
    document.getElementById("sidebar-mastery-bar").style.width = `${pct}%`;
    document.getElementById("sidebar-eta-text").textContent = `Est. finish: Day ${state.days.length} (${formatShortDate(getDayDateIso(state.days.length))})`;

    document.querySelectorAll(".nav-item").forEach(btn => {
      btn.classList.toggle("active", btn.dataset.view === state.currentView);
    });

    const viewTitles = {
      sprints: ["Sprint Planner", `Sprint ${activeSprint} · 2h/Day Hard Cap (${state.days.length} Days Total)`],
      sheet: ["Full Striver A2Z Sheet", `${completedTasks} of ${totalTasks} items mastered across 18 steps`],
      revision: ["Revision Queue", `${starredDue} due today · ${totalStarred} total starred`],
      analytics: ["Roadmap & Daily Logs", `2-Hour Lock-in Telemetry & Sprint Forecast`]
    };
    const [vt, vs] = viewTitles[state.currentView] || viewTitles.sprints;
    document.getElementById("topbar-view-title").textContent = vt;
    document.getElementById("topbar-subtitle").textContent = vs;

    const streak = computeStreak();
    document.getElementById("streak-count").textContent = `${streak}d`;
    document.getElementById("streak-badge").classList.toggle("active", streak > 0);
    document.getElementById("reminder-active-dot").classList.toggle("hidden", !state.reminders.enabled);

    // Mobile strip
    document.getElementById("mob-today-badge").textContent = `Day ${activeDay} · Sprint ${activeSprint}`;
    document.getElementById("mob-rev-count").textContent = String(totalStarred);

    renderRightPanel(activeDay, activeSprint, allTasks);
  }

  function renderRightPanel(activeDayNum, activeSprintNum, allTasks) {
    const dayObj = state.days.find(d => d.dayNumber === activeDayNum) || state.days[0];
    const dayStats = dayObj ? computeDayStats(dayObj) : { allocatedMinutes: 0, completedCount: 0, totalCount: 0, actualMinutes: 0 };
    const dayPct = dayStats.totalCount ? Math.round((dayStats.completedCount / dayStats.totalCount) * 100) : 0;

    document.getElementById("rp-today-title").textContent = `Day ${activeDayNum}`;
    document.getElementById("rp-sprint-badge").textContent = `Sprint ${activeSprintNum}`;
    document.getElementById("rp-today-date").textContent = `${formatShortDate(getDayDateIso(activeDayNum))} · 120m Cap`;
    document.getElementById("rp-today-allocated").textContent = `${dayStats.allocatedMinutes}m`;
    document.getElementById("rp-today-done").textContent = `${dayStats.completedCount} / ${dayStats.totalCount}`;
    document.getElementById("rp-today-logged").textContent = `${dayStats.actualMinutes}m`;
    document.getElementById("rp-today-bar").style.width = `${dayPct}%`;

    // Sprint completion card
    const sprintDays = getSprintDays(activeSprintNum);
    let spCompleted = 0;
    let spTotal = 0;
    let spAllocated = 0;
    let spSpent = 0;

    for (const d of sprintDays) {
      const ds = computeDayStats(d);
      spCompleted += ds.completedCount;
      spTotal += ds.totalCount;
      spAllocated += ds.allocatedMinutes;
      spSpent += ds.actualMinutes;
    }

    const spPct = spTotal ? Math.round((spCompleted / spTotal) * 100) : 0;
    const startD = (activeSprintNum - 1) * DAYS_PER_SPRINT + 1;
    const endD = startD + DAYS_PER_SPRINT - 1;

    document.getElementById("rp-sprint-heading").textContent = `Sprint ${activeSprintNum} (Days ${startD}–${endD})`;
    document.getElementById("rp-sprint-percent").textContent = `${spPct}%`;
    document.getElementById("rp-sprint-bar").style.width = `${spPct}%`;
    document.getElementById("rp-sprint-tasks").textContent = `${spCompleted} / ${spTotal}`;
    document.getElementById("rp-sprint-time").textContent = `${formatMinutesHuman(spSpent)} / ${formatMinutesHuman(spAllocated)}`;
    document.getElementById("rp-roadmap-end").textContent = `Day ${state.days.length} (${formatShortDate(getDayDateIso(state.days.length))})`;
    document.getElementById("mob-sprint-pct").textContent = `${spPct}% sprint`;

    // Revision list card
    const starred = allTasks
      .filter(t => t.starred)
      .sort((a, b) => (a.nextReviewDay || 999) - (b.nextReviewDay || 999));

    const dueCount = starred.filter(t => (t.nextReviewDay || 1) <= activeDayNum).length;
    document.getElementById("rp-revision-count").textContent = `${dueCount} due`;

    const listEl = document.getElementById("rp-revision-list");
    if (starred.length === 0) {
      listEl.innerHTML = `<div class="muted-text" style="font-size:12px;padding:6px 0;">Star any task ("Needs Revision") to queue spaced repetition here.</div>`;
    } else {
      listEl.innerHTML = starred.slice(0, 4).map(t => {
        const isDue = (t.nextReviewDay || 1) <= activeDayNum;
        return `
          <div class="rp-rev-item">
            <div style="min-width:0;flex:1;">
              <div class="rp-rev-title">${escapeHtml(t.title)}</div>
              <div class="rp-rev-meta">${isDue ? "Due today" : `Due Day ${t.nextReviewDay}`} · Step ${t.step}</div>
            </div>
            <button class="btn btn-surface btn-xs rp-mark-rev" data-id="${escapeHtml(t.id)}">Done</button>
          </div>
        `;
      }).join("");
    }
  }

  // ---------- Task Row & Day Card HTML Builders ----------
  function renderTaskRowHtml(task, dayNumber) {
    const diffClass =
      task.difficulty === "Easy" ? "pill-emerald" :
      task.difficulty === "Medium" ? "pill-amber" :
      task.difficulty === "Hard" ? "pill-rose" : "pill-blue";

    return `
      <div class="task-row ${task.completed ? "completed" : ""}" data-task-id="${escapeHtml(task.id)}">
        <div class="task-left">
          <button class="task-checkbox ${task.completed ? "checked" : ""}" data-action="toggle-complete" data-id="${escapeHtml(task.id)}" aria-label="Mark task complete">
            ${task.completed ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg>` : ""}
          </button>
          <div class="task-main">
            <div class="task-title-line">
              <span class="task-title">${escapeHtml(task.title)}</span>
              ${task.url ? `
                <a class="task-ext-link" href="${escapeHtml(task.url)}" target="_blank" rel="noopener noreferrer" title="Open problem / article">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
                </a>
              ` : ""}
            </div>
            <div class="task-meta-line">
              <span class="pill">Step ${task.step} · ${escapeHtml(task.subtopic)}</span>
              <span class="pill ${diffClass}">${escapeHtml(task.difficulty)}</span>
              ${task.starred ? `<span class="pill pill-amber">Rev Day ${task.nextReviewDay || dayNumber}</span>` : ""}
            </div>
          </div>
        </div>
        <div class="task-right">
          <span class="time-chip tabular" title="Estimated duration">Est: ${task.estimatedMinutes}m</span>
          <button class="time-chip actual-time-btn tabular" data-action="edit-actual" data-id="${escapeHtml(task.id)}" title="Click to log actual time on this task">
            Act: ${task.actualMinutes || 0}m
          </button>
          <button class="star-btn ${task.starred ? "starred" : ""}" data-action="toggle-star" data-id="${escapeHtml(task.id)}" title="Star / Needs Revision">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="${task.starred ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>
          </button>
        </div>
      </div>
    `;
  }

  function renderDayCardHtml(day, activeDayNum) {
    const stats = computeDayStats(day);
    const isToday = day.dayNumber === activeDayNum;
    const isOverCap = stats.allocatedMinutes > DAILY_CAP_MINUTES;
    const capPct = Math.min(100, Math.round((stats.allocatedMinutes / DAILY_CAP_MINUTES) * 100));
    const buffer = DAILY_CAP_MINUTES - stats.allocatedMinutes;
    const barTone = isOverCap ? "rose" : stats.allocatedMinutes === DAILY_CAP_MINUTES ? "amber" : "blue";

    const autoFillVal = Math.min(120, Math.max(0,
      day.actualMinutesLogged !== null
        ? day.actualMinutesLogged
        : stats.timerMinutes > 0
          ? stats.timerMinutes
          : stats.completedEstMinutes
    ));

    const statusBadge = day.ended
      ? `<span class="pill pill-emerald">Logged ${day.actualMinutesLogged}m</span>`
      : isToday
        ? `<span class="pill pill-blue">Today</span>`
        : `<span class="pill">Planned</span>`;

    return `
      <article class="day-card ${isToday ? "is-today" : ""} ${day.ended ? "is-ended" : ""}" data-day-card="${day.dayNumber}">
        <header class="day-card-header">
          <div class="day-title-group">
            <span class="day-number">Day ${day.dayNumber}</span>
            <span class="day-date">${formatShortDate(getDayDateIso(day.dayNumber))}</span>
            ${statusBadge}
          </div>

          <div class="day-budget-group">
            <span class="pill tabular">${stats.completedCount} / ${stats.totalCount} done</span>
            <div class="budget-meter" title="Daily hard cap: 120 minutes">
              <span class="budget-text tabular ${isOverCap ? "danger-text" : ""}">
                ${stats.allocatedMinutes} / 120m ${buffer >= 0 ? `(${buffer}m left)` : `(+${Math.abs(buffer)}m over)`}
              </span>
              <div class="budget-bar-wrap">
                <div class="progress-track">
                  <div class="progress-fill ${barTone}" style="width: ${capPct}%"></div>
                </div>
              </div>
            </div>
          </div>
        </header>

        <div class="task-list">
          ${stats.tasks.length > 0
            ? stats.tasks.map(t => renderTaskRowHtml(t, day.dayNumber)).join("")
            : `<div class="day-empty-state">No tasks remaining on Day ${day.dayNumber}. ${day.ended ? "Day finalized." : "Add a task from the A2Z Sheet or end the day."}</div>`
          }
        </div>

        <footer class="day-card-footer">
          <div class="rollover-info">
            ${day.ended
              ? `Day finalized with <strong>${day.actualMinutesLogged}m</strong> actual study time.`
              : `End Day &amp; Reflow: locks completed tasks, rolls unfinished items forward (&le;120m/day).`
            }
            ${stats.timerMinutes > 0 ? `<span class="pill pill-emerald" style="margin-left:6px;">Timer logged: ${stats.timerMinutes}m</span>` : ""}
          </div>

          <div class="rollover-form">
            <label style="font-size:12px;color:var(--text-secondary);" for="actual-input-${day.dayNumber}">Actual (0–120m):</label>
            <input
              id="actual-input-${day.dayNumber}"
              type="number"
              min="0"
              max="120"
              value="${autoFillVal}"
              class="input-field input-sm actual-input tabular"
            />
            <button class="btn btn-surface btn-sm" data-action="autofill-timer" data-day="${day.dayNumber}" title="Pull from live timer / completed estimates">
              Auto-fill
            </button>
            <button class="btn btn-primary btn-sm" data-action="end-day" data-day="${day.dayNumber}">
              ${day.ended ? "Update &amp; Reflow" : "End Day &amp; Reflow"}
            </button>
          </div>
        </footer>
      </article>
    `;
  }

  // ---------- Main Views ----------
  function renderSprintsView(container) {
    const activeDay = getActiveDayNumber();
    const currentSprintNum = getSprintForDay(activeDay);
    const totalSprints = getTotalSprints();

    if (state.sprintFilterTab === "current") {
      state.selectedSprintNumber = currentSprintNum;
    }

    // Build sprint options for tab selection
    let displayedSprints = [];
    if (state.sprintFilterTab === "current") {
      displayedSprints = [currentSprintNum];
    } else if (state.sprintFilterTab === "upcoming") {
      for (let s = currentSprintNum + 1; s <= totalSprints; s++) displayedSprints.push(s);
    } else if (state.sprintFilterTab === "completed") {
      for (let s = 1; s <= totalSprints; s++) {
        const sDays = getSprintDays(s);
        const allEndedOrDone = sDays.length > 0 && sDays.every(d => d.ended || (d.taskIds.length > 0 && d.taskIds.every(id => state.taskMap[id]?.completed)));
        if (allEndedOrDone) displayedSprints.push(s);
      }
    }

    const activeViewSprint = displayedSprints.includes(state.selectedSprintNumber)
      ? state.selectedSprintNumber
      : (displayedSprints[0] || currentSprintNum);

    const sprintDays = state.sprintFilterTab === "current"
      ? getSprintDays(currentSprintNum)
      : displayedSprints.length > 0
        ? getSprintDays(activeViewSprint)
        : [];

    const sStart = (activeViewSprint - 1) * DAYS_PER_SPRINT + 1;
    const sEnd = Math.min(state.days.length, sStart + DAYS_PER_SPRINT - 1);
    const totalSprintAllocated = sprintDays.reduce((sum, d) => sum + computeDayStats(d).allocatedMinutes, 0);

    container.innerHTML = `
      <div class="workspace-toolbar">
        <div class="tabs-group" role="tablist">
          <button class="tab-btn ${state.sprintFilterTab === "current" ? "active" : ""}" data-sprint-tab="current">Current Sprint</button>
          <button class="tab-btn ${state.sprintFilterTab === "upcoming" ? "active" : ""}" data-sprint-tab="upcoming">Upcoming (${Math.max(0, totalSprints - currentSprintNum)})</button>
          <button class="tab-btn ${state.sprintFilterTab === "completed" ? "active" : ""}" data-sprint-tab="completed">Completed</button>
        </div>

        <div class="toolbar-actions">
          ${state.undoSnapshot ? `
            <button id="undo-rollover-btn" class="btn btn-surface btn-sm" title="Undo last rollover">
              ↩ Undo Rollover
            </button>
          ` : ""}
          <button id="resync-schedule-btn" class="btn btn-surface btn-sm" title="Re-pack all uncompleted tasks strictly <= 120m/day">
            ⟳ Re-sync Schedule
          </button>
          <button id="open-sprint-review-btn" class="btn btn-primary btn-sm">
            Review Sprint ${activeViewSprint}
          </button>
        </div>
      </div>

      ${displayedSprints.length > 1 ? `
        <div class="filter-bar">
          <label style="display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600;">
            Select Sprint:
            <select id="upcoming-sprint-select" class="input-select input-sm">
              ${displayedSprints.map(s => `<option value="${s}" ${s === activeViewSprint ? "selected" : ""}>Sprint ${s} (Days ${(s - 1) * 7 + 1}–${Math.min(state.days.length, s * 7)})</option>`).join("")}
            </select>
          </label>
        </div>
      ` : ""}

      ${sprintDays.length > 0 ? `
        <div class="sprint-banner">
          <div>
            <h2 class="sprint-banner-title">Sprint ${activeViewSprint} · Days ${sStart}–${sEnd}</h2>
            <div class="sprint-banner-meta">
              ${formatShortDate(getDayDateIso(sStart))} – ${formatShortDate(getDayDateIso(sEnd))} · Scheduled: <strong>${formatMinutesHuman(totalSprintAllocated)}</strong> / ${formatMinutesHuman(sprintDays.length * 120)} max capacity
            </div>
          </div>
          <span class="pill pill-emerald">Hard Cap: 120m / day</span>
        </div>

        <div class="days-stack">
          ${sprintDays.map(d => renderDayCardHtml(d, activeDay)).join("")}
        </div>
      ` : `
        <div class="panel-card" style="text-align:center;padding:36px 20px;">
          <h3 style="margin:0 0 6px;">No ${escapeHtml(state.sprintFilterTab)} sprints yet</h3>
          <p class="muted-text" style="margin:0;">Complete days in your Current Sprint to unlock completed sprint history.</p>
        </div>
      `}
    `;
  }

  function renderSheetView(container) {
    const stepFilter = state.sheetStepFilter;
    const query = (state.sheetSearch || "").trim().toLowerCase();
    const activeDay = getActiveDayNumber();

    // Map task id -> scheduled day number
    const taskDayMap = {};
    for (const d of state.days) {
      for (const tid of d.taskIds) taskDayMap[tid] = d.dayNumber;
    }

    const filteredSteps = window.A2Z_STEPS.filter(st => stepFilter === "all" || st.step === Number(stepFilter));

    const stepsHtml = filteredSteps.map(stepMeta => {
      const stepTasks = Object.values(state.taskMap)
        .filter(t => t.step === stepMeta.step)
        .filter(t => !query || t.title.toLowerCase().includes(query) || t.subtopic.toLowerCase().includes(query))
        .sort((a, b) => a.orderIndex - b.orderIndex);

      if (stepTasks.length === 0) return "";
      const done = stepTasks.filter(t => t.completed).length;

      return `
        <section class="step-card">
          <div class="step-card-header">
            <div>
              <div class="step-card-title">Step ${stepMeta.step}: ${escapeHtml(stepMeta.title)}</div>
              <div class="step-card-sub">${escapeHtml(stepMeta.subtitle)}</div>
            </div>
            <span class="pill ${done === stepTasks.length ? "pill-emerald" : "pill-blue"} tabular">${done} / ${stepTasks.length}</span>
          </div>
          <div class="task-list">
            ${stepTasks.map(t => {
              const schedDay = taskDayMap[t.id];
              return `
                <div class="task-row ${t.completed ? "completed" : ""}">
                  <div class="task-left">
                    <button class="task-checkbox ${t.completed ? "checked" : ""}" data-action="toggle-complete" data-id="${escapeHtml(t.id)}">
                      ${t.completed ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg>` : ""}
                    </button>
                    <div class="task-main">
                      <div class="task-title-line">
                        <span class="task-title">${escapeHtml(t.title)}</span>
                        <a class="task-ext-link" href="${escapeHtml(t.url)}" target="_blank" rel="noopener noreferrer">
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
                        </a>
                      </div>
                      <div class="task-meta-line">
                        <span class="pill">${escapeHtml(t.subtopic)}</span>
                        <span class="pill">${t.estimatedMinutes}m</span>
                        ${schedDay ? `<span class="pill pill-blue">Day ${schedDay}</span>` : ""}
                      </div>
                    </div>
                  </div>
                  <div class="task-right">
                    ${!t.completed && schedDay !== activeDay ? `
                      <button class="btn btn-surface btn-xs" data-action="move-today" data-id="${escapeHtml(t.id)}" title="Schedule for Today (warns if > 120m)">
                        + Today
                      </button>
                    ` : ""}
                    <button class="star-btn ${t.starred ? "starred" : ""}" data-action="toggle-star" data-id="${escapeHtml(t.id)}">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="${t.starred ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>
                    </button>
                  </div>
                </div>
              `;
            }).join("")}
          </div>
        </section>
      `;
    }).join("");

    container.innerHTML = `
      <div class="filter-bar">
        <input id="sheet-search-input" type="search" class="input-field" placeholder="Search Striver A2Z topic or problem (e.g. Kadane, Binary Search, DP)..." value="${escapeHtml(state.sheetSearch)}" />
        <select id="sheet-step-select" class="input-select">
          <option value="all" ${stepFilter === "all" ? "selected" : ""}>All 18 Steps</option>
          ${window.A2Z_STEPS.map(s => `<option value="${s.step}" ${Number(stepFilter) === s.step ? "selected" : ""}>Step ${s.step}: ${escapeHtml(s.title)}</option>`).join("")}
        </select>
      </div>
      ${stepsHtml || `<div class="panel-card" style="text-align:center;padding:30px;">No matching A2Z problems found.</div>`}
    `;
  }

  function renderRevisionView(container) {
    const activeDay = getActiveDayNumber();
    const starred = Object.values(state.taskMap)
      .filter(t => t.starred)
      .sort((a, b) => (a.nextReviewDay || 1) - (b.nextReviewDay || 1));

    const dueNow = starred.filter(t => (t.nextReviewDay || 1) <= activeDay);
    const upcoming = starred.filter(t => (t.nextReviewDay || 1) > activeDay);

    const buildRevRow = (t) => `
      <div class="task-row">
        <div class="task-left">
          <div class="task-main">
            <div class="task-title-line">
              <span class="task-title">${escapeHtml(t.title)}</span>
              <a class="task-ext-link" href="${escapeHtml(t.url)}" target="_blank" rel="noopener noreferrer">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
              </a>
            </div>
            <div class="task-meta-line">
              <span class="pill">Step ${t.step} · ${escapeHtml(t.subtopic)}</span>
              <span class="pill pill-amber">Interval: ${REVISION_INTERVALS[t.revisionStage || 0]}d</span>
              <span class="pill ${(t.nextReviewDay || 1) <= activeDay ? "pill-rose" : "pill-blue"}">
                ${(t.nextReviewDay || 1) <= activeDay ? "Due Now" : `Due Day ${t.nextReviewDay}`}
              </span>
            </div>
            <div style="font-size:12px;color:var(--text-secondary);margin-top:6px;">
              💡 Pattern Hint: ${escapeHtml(t.hint || "Re-solve without looking at notes and state time/space complexity.")}
            </div>
          </div>
        </div>
        <div class="task-right">
          <button class="btn btn-emerald btn-sm" data-action="mark-revised" data-id="${escapeHtml(t.id)}">Mark Revised</button>
          <button class="btn btn-ghost btn-sm" data-action="toggle-star" data-id="${escapeHtml(t.id)}">Remove</button>
        </div>
      </div>
    `;

    container.innerHTML = `
      <div class="sprint-banner">
        <div>
          <h2 class="sprint-banner-title">Spaced-Repetition Revision Queue</h2>
          <div class="sprint-banner-meta">Intervals advance 1d → 3d → 7d → 14d every time you click "Mark Revised".</div>
        </div>
        <span class="pill pill-amber">${starred.length} Starred</span>
      </div>

      ${starred.length === 0 ? `
        <div class="panel-card" style="text-align:center;padding:36px 20px;">
          <h3 style="margin:0 0 6px;">Your Revision Queue is empty</h3>
          <p class="muted-text" style="margin:0;">Tap the ★ Star icon on any tricky DSA task to queue spaced-repetition recalls.</p>
        </div>
      ` : `
        <section class="step-card">
          <div class="step-card-header">
            <div class="step-card-title">Due Today / Overdue (Day ${activeDay})</div>
            <span class="pill pill-rose">${dueNow.length} due</span>
          </div>
          <div class="task-list">
            ${dueNow.length ? dueNow.map(buildRevRow).join("") : `<div class="day-empty-state">All caught up on today's revisions!</div>`}
          </div>
        </section>

        <section class="step-card">
          <div class="step-card-header">
            <div class="step-card-title">Upcoming Scheduled Reviews</div>
            <span class="pill pill-blue">${upcoming.length} queued</span>
          </div>
          <div class="task-list">
            ${upcoming.length ? upcoming.map(buildRevRow).join("") : `<div class="day-empty-state">No upcoming reviews queued yet.</div>`}
          </div>
        </section>
      `}
    `;
  }

  function renderAnalyticsView(container) {
    const allTasks = Object.values(state.taskMap);
    const totalDone = allTasks.filter(t => t.completed).length;
    const totalMinsDone = allTasks.filter(t => t.completed).reduce((s, t) => s + t.estimatedMinutes, 0);
    const totalLoggedMins = state.days.reduce((s, d) => {
      const ds = computeDayStats(d);
      return s + ds.actualMinutes;
    }, 0);
    const totalSprints = getTotalSprints();

    const sprintRows = [];
    for (let s = 1; s <= totalSprints; s++) {
      const sDays = getSprintDays(s);
      const sStart = (s - 1) * 7 + 1;
      const sEnd = sStart + sDays.length - 1;
      let done = 0, total = 0, alloc = 0, actual = 0;
      for (const d of sDays) {
        const ds = computeDayStats(d);
        done += ds.completedCount;
        total += ds.totalCount;
        alloc += ds.allocatedMinutes;
        actual += ds.actualMinutes;
      }
      sprintRows.push(`
        <div class="task-row">
          <div class="task-left">
            <div class="task-main">
              <div class="task-title">Sprint ${s} (Days ${sStart}–${sEnd})</div>
              <div class="task-meta-line">
                <span>${formatShortDate(getDayDateIso(sStart))} – ${formatShortDate(getDayDateIso(sEnd))}</span>
                <span class="pill tabular">${done} / ${total} tasks</span>
                <span class="pill pill-blue tabular">Alloc: ${formatMinutesHuman(alloc)}</span>
                <span class="pill pill-emerald tabular">Actual: ${formatMinutesHuman(actual)}</span>
              </div>
            </div>
          </div>
          <div class="task-right">
            <button class="btn btn-surface btn-sm" data-action="review-sprint-num" data-sprint="${s}">Review Sprint</button>
          </div>
        </div>
      `);
    }

    container.innerHTML = `
      <div class="kpi-grid">
        <div class="kpi-card">
          <span class="eyebrow">ROADMAP DURATION</span>
          <div class="kpi-value tabular">${state.days.length} Days</div>
          <div class="kpi-sub">${totalSprints} Sprints at &le;120m/day</div>
        </div>
        <div class="kpi-card">
          <span class="eyebrow">TASKS MASTERED</span>
          <div class="kpi-value tabular">${totalDone} / ${allTasks.length}</div>
          <div class="kpi-sub">${formatMinutesHuman(totalMinsDone)} of curriculum</div>
        </div>
        <div class="kpi-card">
          <span class="eyebrow">TOTAL TIME LOGGED</span>
          <div class="kpi-value tabular">${formatMinutesHuman(totalLoggedMins)}</div>
          <div class="kpi-sub">Across timer &amp; End-Day logs</div>
        </div>
        <div class="kpi-card">
          <span class="eyebrow">CURRENT STREAK</span>
          <div class="kpi-value tabular">🔥 ${computeStreak()}d</div>
          <div class="kpi-sub">Finish: ${formatShortDate(getDayDateIso(state.days.length))}</div>
        </div>
      </div>

      <section class="step-card">
        <div class="step-card-header">
          <div>
            <div class="step-card-title">All Sprints Overview</div>
            <div class="step-card-sub">Dynamically updates whenever tasks roll over</div>
          </div>
        </div>
        <div class="task-list">
          ${sprintRows.join("")}
        </div>
      </section>
    `;
  }

  // ---------- Sprint Performance Modal ----------
  function openSprintReviewModal(sprintNumber) {
    const activeDay = getActiveDayNumber();
    const sNum = Number(sprintNumber) || getSprintForDay(activeDay);
    const totalSprints = getTotalSprints();

    const selectEl = document.getElementById("sprint-modal-select");
    selectEl.innerHTML = Array.from({ length: totalSprints }, (_, i) => i + 1)
      .map(n => `<option value="${n}" ${n === sNum ? "selected" : ""}>Sprint ${n}</option>`)
      .join("");

    renderSprintModalBody(sNum);
    document.getElementById("sprint-modal").classList.remove("hidden");
  }

  function renderSprintModalBody(sprintNum) {
    document.getElementById("sprint-modal-title").textContent = `Sprint ${sprintNum} Performance Review`;
    const sDays = getSprintDays(sprintNum);
    const startDay = (sprintNum - 1) * 7 + 1;

    let tasksDone = 0, tasksTotal = 0, totalAllocated = 0, totalSpent = 0, daysActive = 0, completedEst = 0;
    const topicsCovered = new Set();

    const dayBars = [];
    for (let i = 0; i < 7; i++) {
      const dNum = startDay + i;
      const dayObj = sDays.find(d => d.dayNumber === dNum);
      if (dayObj) {
        const ds = computeDayStats(dayObj);
        tasksDone += ds.completedCount;
        tasksTotal += ds.totalCount;
        totalAllocated += ds.allocatedMinutes;
        totalSpent += ds.actualMinutes;
        completedEst += ds.completedEstMinutes;
        if (ds.actualMinutes > 0 || ds.completedCount > 0) daysActive += 1;
        ds.tasks.forEach(t => topicsCovered.add(`Step ${t.step}: ${t.subtopic}`));
        dayBars.push({ dayNum: dNum, allocated: ds.allocatedMinutes, actual: ds.actualMinutes });
      } else {
        dayBars.push({ dayNum: dNum, allocated: 0, actual: 0 });
      }
    }

    const efficiency = totalSpent > 0 ? Math.round((completedEst / totalSpent) * 100) : null;
    const maxScale = Math.max(120, ...dayBars.map(b => Math.max(b.allocated, b.actual)));

    const reflection = state.sprintReflections[sprintNum] || { notes: "", checks: {} };
    const topicList = Array.from(topicsCovered).slice(0, 3);
    const selfCheckPrompts = [
      {
        q: `Can you explain the optimal Time & Space Complexity for ${topicList[0] || "your Sprint tasks"} without checking notes?`,
        a: "State the dominant loop/recursion cost and auxiliary space (e.g., recursion stack vs O(1) two pointers)."
      },
      {
        q: `Did you stick strictly under the 120m daily cap and star any tricky edge cases in ${topicList[1] || "this sprint"}?`,
        a: "Consistency over marathon cramming prevents burnout and improves pattern retention."
      },
      {
        q: `If asked to dry-run ${topicList[2] || "the hardest problem"} from this sprint on paper, do you remember the key invariant?`,
        a: "If unsure, star it right now so spaced repetition brings it back tomorrow!"
      }
    ];

    document.getElementById("sprint-modal-body").innerHTML = `
      <div class="kpi-grid">
        <div class="kpi-card">
          <span class="eyebrow">TIME SPENT</span>
          <div class="kpi-value tabular">${formatMinutesHuman(totalSpent)}</div>
          <div class="kpi-sub">Logged across Sprint ${sprintNum}</div>
        </div>
        <div class="kpi-card">
          <span class="eyebrow">TASKS COMPLETED</span>
          <div class="kpi-value tabular">${tasksDone} / ${tasksTotal}</div>
          <div class="kpi-sub">${tasksTotal ? Math.round((tasksDone / tasksTotal) * 100) : 0}% sprint completion</div>
        </div>
        <div class="kpi-card">
          <span class="eyebrow">DAYS ACTIVE</span>
          <div class="kpi-value tabular">${daysActive} / ${Math.max(1, sDays.length)}</div>
          <div class="kpi-sub">Days with work logged</div>
        </div>
        <div class="kpi-card">
          <span class="eyebrow">ALLOCATED &amp; EFFICIENCY</span>
          <div class="kpi-value tabular">${formatMinutesHuman(totalAllocated)}</div>
          <div class="kpi-sub">Pace efficiency: ${efficiency !== null ? `${efficiency}%` : "Log time to see"}</div>
        </div>
      </div>

      <div class="chart-card">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:8px;">
          <strong style="font-size:13.5px;">Daily Analytics: Actual vs Allocated Minutes (Days ${startDay}–${startDay + 6})</strong>
          <div class="chart-legend" style="margin:0;">
            <span><span class="legend-dot" style="background:rgba(59,130,246,0.5);"></span>Allocated</span>
            <span><span class="legend-dot" style="background:var(--emerald);"></span>Actual</span>
          </div>
        </div>
        <div class="bar-chart-grid">
          <div class="cap-reference-line" style="top: ${26 + Math.round((1 - 120 / maxScale) * 136)}px;">
            <span class="cap-ref-label">120m Cap</span>
          </div>
          ${dayBars.map(b => {
            const allocH = Math.round((b.allocated / maxScale) * 136);
            const actH = Math.round((b.actual / maxScale) * 136);
            return `
              <div class="bar-col">
                <div class="bar-val-lbl tabular">${b.actual}m</div>
                <div class="bars-pair">
                  <div class="bar-track bar-allocated" style="height:${Math.max(2, allocH)}px;" title="Day ${b.dayNum} Allocated: ${b.allocated}m"></div>
                  <div class="bar-track bar-actual" style="height:${Math.max(b.actual > 0 ? 4 : 0, actH)}px;" title="Day ${b.dayNum} Actual: ${b.actual}m"></div>
                </div>
                <div class="bar-day-lbl tabular">D${b.dayNum}</div>
              </div>
            `;
          }).join("")}
        </div>
      </div>

      <div style="margin-top:18px;">
        <span class="eyebrow">SPRINT SELF-CHECK QUIZ</span>
        ${selfCheckPrompts.map((item, idx) => `
          <div class="quiz-item">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;">
              <div style="font-size:13px;font-weight:600;">${idx + 1}. ${escapeHtml(item.q)}</div>
              <button class="btn btn-xs ${reflection.checks?.[idx] ? "btn-emerald" : "btn-surface"}" data-quiz-toggle="${idx}" data-sprint="${sprintNum}">
                ${reflection.checks?.[idx] ? "✓ Solid" : "Mark Solid"}
              </button>
            </div>
            <div style="font-size:12px;color:var(--text-secondary);margin-top:6px;">Check: ${escapeHtml(item.a)}</div>
          </div>
        `).join("")}
      </div>

      <div style="margin-top:14px;">
        <span class="eyebrow">END-OF-SPRINT REFLECTION</span>
        <textarea id="sprint-reflection-notes" class="textarea-field" rows="3" style="width:100%;" placeholder="What DSA pattern clicked this sprint? What caused rollover?">${escapeHtml(reflection.notes || "")}</textarea>
        <div style="display:flex;justify-content:flex-end;margin-top:8px;">
          <button id="save-sprint-reflection-btn" class="btn btn-primary btn-sm" data-sprint="${sprintNum}">Save Reflection</button>
        </div>
      </div>
    `;
  }

  // ---------- Reminders & PWA Setup Modal ----------
  const SNIPPETS = {
    manifest: `{
  "name": "Sam DSA Lockin",
  "short_name": "DSA Lockin",
  "description": "2-hour daily hard-capped Striver A2Z DSA sprint tracker",
  "start_url": "./",
  "display": "standalone",
  "background_color": "#09090b",
  "theme_color": "#09090b",
  "orientation": "portrait-primary",
  "icons": [
    {
      "src": "./icon.svg",
      "sizes": "any",
      "type": "image/svg+xml",
      "purpose": "any maskable"
    }
  ]
}`,
    sw: `const CACHE_NAME = "sam-dsa-lockin-v1";
const ASSETS = ["./", "./index.html", "./styles.css", "./app.js", "./data/a2z-sheet.js", "./manifest.json", "./icon.svg"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)));
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  e.respondWith(
    caches.match(e.request).then((cached) => cached || fetch(e.request))
  );
});

self.addEventListener("push", (e) => {
  const data = e.data ? e.data.json() : { title: "Sam DSA Lockin", body: "Time for your 2h DSA lock-in!" };
  e.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: "./icon.svg",
      badge: "./icon.svg",
      tag: data.tag || "dsa-streak-reminder",
      data: { url: data.url || "./" }
    })
  );
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(clients.openWindow(e.notification.data?.url || "./"));
});`,
    netlify: `// netlify/functions/send-reminders.js
// Schedule in netlify.toml: [functions."send-reminders"] schedule = "0 11,15,17 * * *"
const webpush = require("web-push");

webpush.setVapidDetails(
  "mailto:sam@example.com",
  process.env.VAPID_PUBLIC_KEY,
  process.env.VAPID_PRIVATE_KEY
);

exports.handler = async () => {
  const subscription = JSON.parse(process.env.SAM_PUSH_SUBSCRIPTION_JSON || "{}");
  if (!subscription.endpoint) return { statusCode: 200, body: "No push subscription configured." };

  const hourIst = (new Date().getUTCHours() + 5) % 24;
  const payload = hourIst >= 22
    ? { title: "🔥 Streak Rescue!", body: "Last call for Sam DSA Lockin today — even 15m saves your streak!" }
    : { title: "Sam DSA Lockin", body: "Your 2-hour Striver A2Z window is ready. Lock in!" };

  await webpush.sendNotification(subscription, JSON.stringify(payload));
  return { statusCode: 200, body: "Push sent" };
};`
  };

  let activePwaTab = "reminders";

  function openPwaModal() {
    renderPwaModalBody();
    document.getElementById("pwa-modal").classList.remove("hidden");
  }

  function renderPwaModalBody() {
    const perm = "Notification" in window ? Notification.permission : "unsupported";
    const body = document.getElementById("pwa-modal-body");

    body.innerHTML = `
      <div class="tabs-group" style="margin-bottom:14px;">
        <button class="tab-btn ${activePwaTab === "reminders" ? "active" : ""}" data-pwa-tab="reminders">Duolingo Reminders</button>
        <button class="tab-btn ${activePwaTab === "install" ? "active" : ""}" data-pwa-tab="install">Phone Install Guide</button>
        <button class="tab-btn ${activePwaTab === "code" ? "active" : ""}" data-pwa-tab="code">PWA &amp; Push Code</button>
      </div>

      ${activePwaTab === "reminders" ? `
        <div class="panel-card" style="background:var(--bg-elevated);margin-bottom:12px;">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
            <div>
              <strong>Browser Notification Permission:</strong>
              <span class="pill ${perm === "granted" ? "pill-emerald" : perm === "denied" ? "pill-rose" : "pill-amber"}" style="margin-left:6px;">${perm}</span>
            </div>
            <div style="display:flex;gap:8px;">
              <button id="req-notif-perm-btn" class="btn btn-surface btn-sm">Enable Browser Alerts</button>
              <button id="test-notif-btn" class="btn btn-primary btn-sm">Test Notification</button>
            </div>
          </div>
          <p style="margin:8px 0 0;font-size:12px;color:var(--text-secondary);">
            When the app is open, escalation reminders trigger automatically at your set times. For background phone lock-screen push when the app is closed, deploy on Netlify HTTPS using the Push Code tab.
          </p>
        </div>

        ${state.reminders.tiers.map((tier, idx) => `
          <div class="reminder-tier">
            <div style="flex:1;min-width:200px;">
              <div style="font-weight:700;font-size:13.5px;">${escapeHtml(tier.label)}</div>
              <div style="font-size:12px;color:var(--text-secondary);margin-top:2px;">"${escapeHtml(tier.msg)}"</div>
            </div>
            <div style="display:flex;align-items:center;gap:8px;">
              <input type="time" class="input-field input-sm" value="${escapeHtml(tier.time)}" data-tier-time="${idx}" />
              <button class="btn btn-sm ${tier.enabled ? "btn-emerald" : "btn-surface"}" data-tier-toggle="${idx}">
                ${tier.enabled ? "Active" : "Paused"}
              </button>
            </div>
          </div>
        `).join("")}
      ` : activePwaTab === "install" ? `
        <div class="quiz-item">
          <strong>📱 iPhone / iPad (Safari)</strong>
          <ol style="margin:8px 0 0;padding-left:18px;color:var(--text-secondary);font-size:13px;">
            <li>Open your deployed Netlify HTTPS URL in <strong>Safari</strong>.</li>
            <li>Tap the <strong>Share</strong> icon (square with upward arrow).</li>
            <li>Select <strong>Add to Home Screen</strong> → tap <strong>Add</strong>.</li>
            <li>Launch <em>Sam DSA Lockin</em> from your home screen in full standalone dark mode (required on iOS 16.4+ for Web Push!).</li>
          </ol>
        </div>
        <div class="quiz-item">
          <strong>🤖 Android (Chrome / Edge)</strong>
          <ol style="margin:8px 0 0;padding-left:18px;color:var(--text-secondary);font-size:13px;">
            <li>Open your HTTPS site in <strong>Chrome</strong>.</li>
            <li>Tap the <strong>⋮ menu</strong> → <strong>Install app</strong> / <strong>Add to Home screen</strong>.</li>
            <li>Allow Notifications when prompted for lock-screen streak alerts.</li>
          </ol>
        </div>
      ` : `
        <p style="margin:0 0 10px;font-size:12.5px;color:var(--text-secondary);">
          All 3 files are already included in your project folder. Copy or customize them below for Netlify HTTPS + <code>web-push</code> scheduled reminders.
        </p>

        <div class="code-block-wrap">
          <div class="code-block-head">
            <span>manifest.json</span>
            <button class="btn btn-surface btn-xs" data-copy-snippet="manifest">Copy</button>
          </div>
          <pre class="code-pre">${escapeHtml(SNIPPETS.manifest)}</pre>
        </div>

        <div class="code-block-wrap">
          <div class="code-block-head">
            <span>sw.js (Service Worker + Push Listener)</span>
            <button class="btn btn-surface btn-xs" data-copy-snippet="sw">Copy</button>
          </div>
          <pre class="code-pre">${escapeHtml(SNIPPETS.sw)}</pre>
        </div>

        <div class="code-block-wrap">
          <div class="code-block-head">
            <span>netlify/functions/send-reminders.js</span>
            <button class="btn btn-surface btn-xs" data-copy-snippet="netlify">Copy</button>
          </div>
          <pre class="code-pre">${escapeHtml(SNIPPETS.netlify)}</pre>
        </div>
      `}
    `;
  }

  async function requestNotificationPermission() {
    if (!("Notification" in window)) {
      showToast("Not Supported", "Browser Notification API isn't available here; in-app alerts still work.", "amber");
      return;
    }
    const perm = await Notification.requestPermission();
    if (perm === "granted") {
      state.reminders.enabled = true;
      saveState();
      showToast("Notifications Enabled", "Duolingo-style streak nudges are now armed!", "emerald");
    } else {
      showToast("Permission " + perm, "Using in-app toast reminders as fallback.", "amber");
    }
    renderPwaModalBody();
    renderSidebarAndChrome();
  }

  async function triggerNotification(title, bodyText) {
    // Always show crisp in-app toast fallback
    showToast(title, bodyText, "amber", 6000);

    if ("Notification" in window && Notification.permission === "granted") {
      try {
        const reg = await navigator.serviceWorker?.getRegistration();
        if (reg && reg.showNotification) {
          await reg.showNotification(title, {
            body: bodyText,
            icon: "./icon.svg",
            tag: "sam-dsa-lockin-alert"
          });
        } else {
          new Notification(title, { body: bodyText, icon: "./icon.svg" });
        }
      } catch {
        // Fallback already displayed
      }
    }
  }

  function startReminderWatcher() {
    if (reminderCheckInterval) clearInterval(reminderCheckInterval);
    reminderCheckInterval = setInterval(() => {
      const now = new Date();
      const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
      const dateKey = todayIsoDate();
      for (const tier of state.reminders.tiers) {
        if (!tier.enabled) continue;
        const fireKey = `${dateKey}-${tier.id}-${hhmm}`;
        if (tier.time === hhmm && !firedReminderKeys.has(fireKey)) {
          firedReminderKeys.add(fireKey);
          triggerNotification(`Sam DSA Lockin · ${tier.label}`, tier.msg);
        }
      }
    }, 30000);
  }

  // ---------- Master Render ----------
  function renderAll() {
    renderSidebarAndChrome();
    populateTimerSelectors();
    syncTimerUI();

    const container = document.getElementById("view-container");
    if (state.currentView === "sprints") renderSprintsView(container);
    else if (state.currentView === "sheet") renderSheetView(container);
    else if (state.currentView === "revision") renderRevisionView(container);
    else renderAnalyticsView(container);
  }

  // ---------- Event Wiring ----------
  function bindEvents() {
    // Mobile sidebar drawer
    const sidebar = document.getElementById("sidebar");
    const backdrop = document.getElementById("sidebar-backdrop");
    const closeSidebar = () => {
      sidebar.classList.remove("open");
      backdrop.classList.add("hidden");
    };
    document.getElementById("open-sidebar-btn").addEventListener("click", () => {
      sidebar.classList.add("open");
      backdrop.classList.remove("hidden");
    });
    document.getElementById("close-sidebar-btn").addEventListener("click", closeSidebar);
    backdrop.addEventListener("click", closeSidebar);

    // Sidebar Navigation
    document.querySelectorAll(".nav-item").forEach(btn => {
      btn.addEventListener("click", () => {
        state.currentView = btn.dataset.view;
        saveState();
        renderAll();
        closeSidebar();
      });
    });

    // Demo & Reset
    document.getElementById("load-demo-btn").addEventListener("click", () => {
      state = createDemoState();
      saveState();
      renderAll();
      closeSidebar();
      showToast("Demo Data Loaded", "Loaded Day 4 mid-Sprint 1 progress with rollover history.", "blue");
    });

    document.getElementById("reset-data-btn").addEventListener("click", () => {
      openConfirmModal(
        "Reset All Progress?",
        "This clears all completed tasks, timer logs, revisions, and restores Day 1 of Striver's A2Z sheet.",
        "Reset to Day 1",
        () => {
          state = createFreshState();
          saveState();
          renderAll();
          closeSidebar();
          showToast("Workspace Reset", "Fresh 2h/day Striver A2Z roadmap initialized from Day 1.", "blue");
        }
      );
    });

    // Topbar Timer & Drawer
    document.getElementById("topbar-timer-toggle").addEventListener("click", toggleTimer);
    document.getElementById("topbar-timer-expand").addEventListener("click", () => {
      document.getElementById("timer-drawer").classList.toggle("hidden");
    });
    document.getElementById("timer-start-pause-btn").addEventListener("click", toggleTimer);
    document.getElementById("timer-reset-btn").addEventListener("click", resetTimer);
    document.getElementById("timer-plus15-btn").addEventListener("click", () => addTimerMinutes(15));
    document.getElementById("timer-log-btn").addEventListener("click", logTimerToDay);

    document.getElementById("rp-timer-toggle").addEventListener("click", toggleTimer);
    document.getElementById("rp-timer-plus15").addEventListener("click", () => addTimerMinutes(15));
    document.getElementById("rp-timer-save").addEventListener("click", logTimerToDay);

    document.getElementById("timer-day-select").addEventListener("change", (e) => {
      state.timer.targetDayNumber = Number(e.target.value);
      state.timer.targetTaskId = null;
      saveState();
      populateTimerSelectors();
    });
    document.getElementById("timer-task-select").addEventListener("change", (e) => {
      state.timer.targetTaskId = e.target.value || null;
      saveState();
    });

    // Right panel & Mobile quick actions
    document.getElementById("rp-review-sprint-btn").addEventListener("click", () => openSprintReviewModal(getSprintForDay(getActiveDayNumber())));
    document.getElementById("mob-review-sprint-btn").addEventListener("click", () => openSprintReviewModal(getSprintForDay(getActiveDayNumber())));
    document.getElementById("rp-open-revision-btn").addEventListener("click", () => {
      state.currentView = "revision";
      saveState();
      renderAll();
    });
    document.getElementById("mob-revision-jump-btn").addEventListener("click", () => {
      state.currentView = "revision";
      saveState();
      renderAll();
    });

    document.getElementById("rp-revision-list").addEventListener("click", (e) => {
      const btn = e.target.closest(".rp-mark-rev");
      if (btn) markTaskRevised(btn.dataset.id);
    });

    // PWA Modal Trigger
    document.getElementById("open-pwa-btn").addEventListener("click", openPwaModal);

    // Modals Close & Confirm
    document.querySelectorAll(".modal-close").forEach(btn => {
      btn.addEventListener("click", () => closeModal(btn.dataset.close));
    });
    document.querySelectorAll(".modal-overlay").forEach(overlay => {
      overlay.addEventListener("click", (e) => {
        if (e.target === overlay) overlay.classList.add("hidden");
      });
    });
    document.getElementById("confirm-cancel-btn").addEventListener("click", () => closeModal("confirm-modal"));
    document.getElementById("confirm-ok-btn").addEventListener("click", () => {
      closeModal("confirm-modal");
      if (typeof confirmCallback === "function") {
        const fn = confirmCallback;
        confirmCallback = null;
        fn();
      }
    });

    // Sprint Modal Events
    document.getElementById("sprint-modal-select").addEventListener("change", (e) => {
      renderSprintModalBody(Number(e.target.value));
    });
    document.getElementById("sprint-modal-body").addEventListener("click", (e) => {
      const qBtn = e.target.closest("[data-quiz-toggle]");
      if (qBtn) {
        const idx = qBtn.dataset.quizToggle;
        const sNum = Number(qBtn.dataset.sprint);
        if (!state.sprintReflections[sNum]) state.sprintReflections[sNum] = { notes: "", checks: {} };
        state.sprintReflections[sNum].checks[idx] = !state.sprintReflections[sNum].checks[idx];
        saveState();
        renderSprintModalBody(sNum);
      }
      if (e.target.id === "save-sprint-reflection-btn") {
        const sNum = Number(e.target.dataset.sprint);
        const notes = document.getElementById("sprint-reflection-notes").value;
        if (!state.sprintReflections[sNum]) state.sprintReflections[sNum] = { notes: "", checks: {} };
        state.sprintReflections[sNum].notes = notes;
        saveState();
        showToast("Reflection Saved", `Sprint ${sNum} reflection persisted locally.`, "emerald");
      }
    });

    // PWA Modal Events
    document.getElementById("pwa-modal-body").addEventListener("click", (e) => {
      const tabBtn = e.target.closest("[data-pwa-tab]");
      if (tabBtn) {
        activePwaTab = tabBtn.dataset.pwaTab;
        renderPwaModalBody();
      }
      if (e.target.id === "req-notif-perm-btn") requestNotificationPermission();
      if (e.target.id === "test-notif-btn") {
        triggerNotification("Sam DSA Lockin 🔥", "Test alert: 120m daily cap awaits! Don't break your streak.");
      }
      const tierBtn = e.target.closest("[data-tier-toggle]");
      if (tierBtn) {
        const idx = Number(tierBtn.dataset.tierToggle);
        state.reminders.tiers[idx].enabled = !state.reminders.tiers[idx].enabled;
        saveState();
        renderPwaModalBody();
      }
      const copyBtn = e.target.closest("[data-copy-snippet]");
      if (copyBtn) {
        const key = copyBtn.dataset.copySnippet;
        navigator.clipboard?.writeText(SNIPPETS[key]).then(() => {
          showToast("Copied Snippet", `Copied ${key} code to clipboard.`, "emerald", 2500);
        });
      }
    });

    document.getElementById("pwa-modal-body").addEventListener("change", (e) => {
      if (e.target.dataset.tierTime !== undefined) {
        const idx = Number(e.target.dataset.tierTime);
        state.reminders.tiers[idx].time = e.target.value;
        saveState();
      }
    });

    // Main View Event Delegation
    const viewContainer = document.getElementById("view-container");
    viewContainer.addEventListener("click", (e) => {
      const tabBtn = e.target.closest("[data-sprint-tab]");
      if (tabBtn) {
        state.sprintFilterTab = tabBtn.dataset.sprintTab;
        saveState();
        renderAll();
        return;
      }

      if (e.target.id === "undo-rollover-btn") {
        handleUndoRollover();
        return;
      }
      if (e.target.id === "resync-schedule-btn") {
        handleResyncSchedule();
        return;
      }
      if (e.target.id === "open-sprint-review-btn") {
        const activeDay = getActiveDayNumber();
        openSprintReviewModal(state.selectedSprintNumber || getSprintForDay(activeDay));
        return;
      }

      const actionEl = e.target.closest("[data-action]");
      if (!actionEl) return;

      const action = actionEl.dataset.action;
      if (action === "toggle-complete") toggleTaskCompleted(actionEl.dataset.id);
      else if (action === "toggle-star") toggleTaskStar(actionEl.dataset.id);
      else if (action === "edit-actual") updateTaskActualMinutes(actionEl.dataset.id);
      else if (action === "mark-revised") markTaskRevised(actionEl.dataset.id);
      else if (action === "move-today") moveTaskToDay(actionEl.dataset.id, getActiveDayNumber());
      else if (action === "review-sprint-num") openSprintReviewModal(Number(actionEl.dataset.sprint));
      else if (action === "autofill-timer") {
        const dayNum = Number(actionEl.dataset.day);
        const dayObj = state.days.find(d => d.dayNumber === dayNum);
        const stats = dayObj ? computeDayStats(dayObj) : { timerMinutes: 0, completedEstMinutes: 0 };
        const liveMin = state.timer.targetDayNumber === dayNum ? Math.round(getCurrentTimerSeconds() / 60) : 0;
        const val = Math.min(120, stats.timerMinutes + liveMin || stats.completedEstMinutes);
        const inp = document.getElementById(`actual-input-${dayNum}`);
        if (inp) inp.value = String(val);
        showToast("Auto-filled", `Filled ${val}m for Day ${dayNum}.`, "blue", 2200);
      } else if (action === "end-day") {
        const dayNum = Number(actionEl.dataset.day);
        const inp = document.getElementById(`actual-input-${dayNum}`);
        handleEndDayRollover(dayNum, inp ? inp.value : 0);
      }
    });

    viewContainer.addEventListener("change", (e) => {
      if (e.target.id === "upcoming-sprint-select") {
        state.selectedSprintNumber = Number(e.target.value);
        saveState();
        renderAll();
      }
      if (e.target.id === "sheet-step-select") {
        state.sheetStepFilter = e.target.value;
        saveState();
        renderAll();
      }
    });

    viewContainer.addEventListener("input", (e) => {
      if (e.target.id === "sheet-search-input") {
        state.sheetSearch = e.target.value;
        saveState();
        renderSheetView(viewContainer);
        // Preserve cursor position
        const nextInput = document.getElementById("sheet-search-input");
        if (nextInput) {
          nextInput.focus();
          const len = nextInput.value.length;
          nextInput.setSelectionRange(len, len);
        }
      }
    });
  }

  // ---------- Bootstrap & Service Worker Registration ----------
  function init() {
    bindEvents();
    renderAll();

    timerInterval = setInterval(() => {
      if (state.timer.running) syncTimerUI();
    }, 1000);

    startReminderWatcher();

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("./sw.js").catch(() => {
        // Safe no-op on file:// or non-HTTPS local preview
      });
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();