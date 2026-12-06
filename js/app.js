/* =========================================================
   Smart Run Planner
   DATA   → Open-Meteo forecast, Nominatim geocoding,
            browser geolocation, user preferences & feedback
   MODEL  → run score (0–100) for every hour, best-window
            search, regression model (feels-like temp + wind
            → comfort) trained on the user's feedback
   ACTION → recommendation + explanation, clothing advice,
            notifications, automatic refresh, adaptive theme
   ========================================================= */

const $ = (id) => document.getElementById(id);

const cityInput = $("cityInput");
const searchBtn = $("searchBtn");
const locationBtn = $("locationBtn");
const favoriteBtn = $("favoriteBtn");
const notifyBtn = $("notifyBtn");

/* ---------- State ---------- */

let currentCity = "";
let lastCoords = null;
let weatherData = null;          // full Open-Meteo response
let currentUnit = localStorage.getItem("unit") || "C";
let lastNotifiedKey = "";

const DEFAULT_PROFILE = {
    idealTemp: 10,     // personal ideal "feels like" temperature (°C), learned
    duration: 1,       // run length in hours
    fromHour: 6,       // available from
    toHour: 22,        // must finish by
    darkOk: false,
    history: []        // feedback log: { date, feelsLike, feeling, idealAfter }
};

let profile = loadProfile();

function loadProfile() {
    try {
        return { ...DEFAULT_PROFILE, ...JSON.parse(localStorage.getItem("runProfile")) };
    } catch {
        return { ...DEFAULT_PROFILE };
    }
}

function saveProfile() {
    localStorage.setItem("runProfile", JSON.stringify(profile));
}

/* DATA */

searchBtn.addEventListener("click", searchCity);

cityInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") searchCity();
});

function searchCity() {
    const city = cityInput.value.trim();

    if (city === "") {
        alert("Please enter a city.");
        return;
    }

    getCoordinates(city);
}

locationBtn.addEventListener("click", () => {

    if (!navigator.geolocation) {
        alert("Geolocation is not supported by your browser.");
        return;
    }

    navigator.geolocation.getCurrentPosition(
        async (position) => {
            const lat = position.coords.latitude;
            const lon = position.coords.longitude;

            await reverseGeocode(lat, lon);
            getWeather(lat, lon);
        },
        () => alert("Unable to retrieve your location.")
    );
});

async function getCoordinates(city) {
    try {
        const response = await fetch(
            `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(city)}`
        );

        if (!response.ok) throw new Error(`Geocoding failed (${response.status})`);

        const data = await response.json();

        if (data.length === 0) {
            alert("City not found.");
            return;
        }

        setCity(data[0].display_name.split(",")[0]);
        getWeather(data[0].lat, data[0].lon);

    } catch (error) {
        console.error(error);
        alert("Error while searching city.");
    }
}

async function reverseGeocode(lat, lon) {
    try {
        const response = await fetch(
            `https://nominatim.openstreetmap.org/reverse?format=json&zoom=10&accept-language=en&lat=${lat}&lon=${lon}`
        );
        const data = await response.json();
        const a = data.address || {};

        setCity(a.city || a.town || a.village || a.municipality ||
            (data.display_name || "My location").split(",")[0]);

    } catch (error) {
        console.error(error);
        setCity("My location");
    }
}

function setCity(name) {
    currentCity = name;
    if (name !== "My location") localStorage.setItem("lastCity", name);
    $("cityName").textContent = name;
    $("plannerCity").textContent = name;
}

async function getWeather(lat, lon, silent = false) {

    const params = new URLSearchParams({
        latitude: lat,
        longitude: lon,
        current: "temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,weather_code,is_day",
        hourly: "temperature_2m,apparent_temperature,relative_humidity_2m,precipitation_probability," +
                "precipitation,wind_speed_10m,uv_index,is_day,weather_code",
        daily: "weather_code,temperature_2m_max,temperature_2m_min",
        timezone: "auto",
        forecast_days: 7,
        past_days: 1          // yesterday's weather, so the user can rate an earlier run
    });

    try {
        const response = await fetch(`https://api.open-meteo.com/v1/forecast?${params}`);

        if (!response.ok) throw new Error(`Weather API error (${response.status})`);

        weatherData = await response.json();
        lastCoords = { lat, lon };

        renderAll();

    } catch (error) {
        console.error(error);
        if (!silent) alert("Weather data unavailable: " + error.message);
    }
}

/* MODEL */

// Index of the current hour in the hourly arrays
function currentHourIndex() {
    const hour = weatherData.current.time.slice(0, 13);      // "2026-11-21T11"
    const i = weatherData.hourly.time.findIndex((t) => t.startsWith(hour));
    return i < 0 ? 0 : i;
}

function hourOf(i) {
    return Number(weatherData.hourly.time[i].slice(11, 13));
}

function isAvailableHour(hour) {
    return hour >= profile.fromHour && hour < profile.toHour;
}

/*
 * Rates one hour for running, 0–100.
 * Starts at 100 and subtracts penalty points for each factor.
 * Each penalty is stored with a reason so the decision can be explained.
 */
function scoreHour(i) {
    const h = weatherData.hourly;

    if (!isAvailableHour(hourOf(i))) {
        return { score: null, reasons: [] };
    }

    const feels = h.apparent_temperature[i];
    const temp = h.temperature_2m[i];
    const rainChance = h.precipitation_probability[i] ?? 0;
    const precip = h.precipitation[i] ?? 0;
    const wind = h.wind_speed_10m[i];
    const uv = h.uv_index[i] ?? 0;
    const humidity = h.relative_humidity_2m[i];
    const code = h.weather_code[i];
    const isDay = h.is_day[i] === 1;

    let score = 100;
    const reasons = [];

    const penalize = (points, text) => {
        points = Math.round(points);
        if (points >= 1) {
            score -= points;
            reasons.push({ points, text });
        }
    };

    // 1. Personal comfort: regression model if trained, otherwise the rule-based ideal
    if (comfortModel) {
        const p = predictFeeling(feels, wind);       // -1 = cold … +1 = hot
        penalize(Math.min(Math.abs(p) * 40, 50),
            p < 0 ? "model predicts you'll feel cold" : "model predicts you'll feel hot");
    } else {
        const diff = Math.abs(feels - profile.idealTemp);
        penalize(Math.min(diff * 3, 50),
            feels < profile.idealTemp ? "colder than you like" : "warmer than you like");
    }

    // 2. Rain
    penalize(rainChance * 0.4, `${rainChance}% chance of rain`);
    if (precip > 0.2) penalize(15, `${precip} mm precipitation`);

    // 3. Wind
    if (wind > 15) penalize(Math.min((wind - 15) * 1.5, 30), `wind ${Math.round(wind)} km/h`);

    // 4. Sun / heat
    if (isDay && uv > 5) penalize((uv - 5) * 5, `high UV (${uv})`);
    if (feels > 20 && humidity > 70) penalize(10, `humid (${humidity}%)`);

    // 5. Safety
    if (temp >= -3 && temp <= 1 && (precip > 0 || rainChance > 40)) penalize(25, "risk of ice");
    if (code >= 95) penalize(60, "thunderstorm");
    else if ((code >= 71 && code <= 77) || code === 85 || code === 86) penalize(15, "snow");
    if (!isDay && !profile.darkOk) penalize(15, "dark");

    reasons.sort((a, b) => b.points - a.points);

    return { score: Math.max(0, Math.round(score)), reasons };
}

/*
 * Finds the best time windows for a run of profile.duration hours
 * between hourly indexes [start, end). Returns up to n windows that
 * don't overlap, best first.
 */
function findBestWindows(start, end, n = 3) {
    const duration = profile.duration;
    const candidates = [];

    for (let s = start; s + duration <= end; s++) {
        const hours = [];
        for (let k = 0; k < duration; k++) hours.push(scoreHour(s + k));

        if (hours.some((x) => x.score === null)) continue;

        const avg = hours.reduce((sum, x) => sum + x.score, 0) / duration;
        const worst = hours.reduce((a, b) => (a.score <= b.score ? a : b));

        candidates.push({ start: s, score: Math.round(avg), reasons: worst.reasons });
    }

    candidates.sort((a, b) => b.score - a.score || a.start - b.start);

    const picked = [];
    for (const c of candidates) {
        if (picked.every((p) => Math.abs(p.start - c.start) > duration)) picked.push(c);
        if (picked.length === n) break;
    }
    return picked;
}

function verdict(score) {
    if (score >= 80) return "Great";
    if (score >= 60) return "Good";
    if (score >= 40) return "OK";
    return "Poor";
}

function scoreColor(score) {
    if (score === null) return "rgba(255,255,255,.15)";
    return `hsl(${Math.round(score * 1.2)}, 70%, 45%)`;   // 0 = red, 100 = green
}

/*
 * Clothing advice. The temperature is shifted by the user's personal
 * offset: someone whose ideal is 14 °C feels colder than an average runner (10 °C).
 */
function clothingAdvice(i) {
    const h = weatherData.hourly;
    const adjusted = h.apparent_temperature[i] - (idealTempFor(h.wind_speed_10m[i]) - 10);
    const items = [];

    if (adjusted >= 18) items.push("singlet and shorts");
    else if (adjusted >= 10) items.push("t-shirt and shorts");
    else if (adjusted >= 4) items.push("long sleeve top, shorts or light tights");
    else if (adjusted >= -3) items.push("long sleeve + light jacket, tights, thin gloves");
    else items.push("thermal base layer, jacket, tights, hat and gloves");

    if ((h.precipitation_probability[i] ?? 0) > 40) items.push("waterproof jacket");
    if (h.is_day[i] === 1 && (h.uv_index[i] ?? 0) > 5) items.push("cap and sunscreen");
    if (h.is_day[i] === 0) items.push("reflective vest or headlamp");
    if (h.temperature_2m[i] <= 1 && (h.precipitation[i] > 0 || h.precipitation_probability[i] > 40)) {
        items.push("shoes with good grip");
    }
    return items.join(", ");
}

/* =========================================================
   MODEL: MACHINE LEARNING (multiple linear regression)

   Training data: the user's feedback after each run.
     x1 = "feels like" temperature (°C), x2 = wind speed (km/h)
     y  = feeling: too cold = -1, just right = 0, too hot = +1

   Model:   y = b0 + b1·(T/10) + b2·(wind/10)
   Trained with least squares + small ridge regularisation
   (keeps the model stable when there are only a few samples).

   Ideal temperature = T where the model predicts y = 0:
     T_ideal = -10 · (b0 + b2·wind/10) / b1

   Safeguards (small data sets give unstable models):
     • at least MIN_SAMPLES answers, at least 2 different answers
       and a temperature range of at least MIN_TEMP_RANGE °C
     • domain knowledge: wind can only make you feel colder,
       so b2 must be ≤ 0. If the fit gives b2 > 0 the model is
       retrained with temperature only (b2 = 0)
     • warmer must feel hotter (b1 > 0)
     • the ideal temperature must lie near the data that was seen,
       otherwise the model would be extrapolating
   Until all checks pass, the simple rule-based ideal temperature
   is used (cold start).
   ========================================================= */

const FEELING_VALUE = { cold: -1, ok: 0, hot: 1 };
const MIN_SAMPLES = 6;
const MIN_TEMP_RANGE = 5;
const RIDGE_LAMBDA = 0.5;

let comfortModel = null;   // { b: [b0, b1, b2], n, r2, accuracy, windUsed }
let modelProblem = "";     // why the model is not used (shown to the user)

function features(feelsLike, wind) {
    return [1, feelsLike / 10, wind / 10];      // scaled so coefficients are comparable
}

function dot(a, b) {
    return a.reduce((sum, x, i) => sum + x * b[i], 0);
}

// Solves A·x = v with Gaussian elimination (partial pivoting)
function solveLinearSystem(A, v) {
    const n = v.length;
    const M = A.map((row, i) => [...row, v[i]]);

    for (let col = 0; col < n; col++) {
        let pivot = col;
        for (let r = col + 1; r < n; r++) {
            if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
        }
        if (Math.abs(M[pivot][col]) < 1e-9) return null;
        [M[col], M[pivot]] = [M[pivot], M[col]];

        for (let r = 0; r < n; r++) {
            if (r === col) continue;
            const f = M[r][col] / M[col][col];
            for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
        }
    }
    return M.map((row, i) => row[n] / row[i]);
}

// Ridge least squares: (XᵀX + λI)·b = Xᵀy   (intercept is not regularised)
function fitLeastSquares(X, y) {
    const k = X[0].length;
    const A = Array.from({ length: k }, () => Array(k).fill(0));
    const v = Array(k).fill(0);

    X.forEach((row, n) => {
        for (let i = 0; i < k; i++) {
            v[i] += row[i] * y[n];
            for (let j = 0; j < k; j++) A[i][j] += row[i] * row[j];
        }
    });
    for (let i = 1; i < k; i++) A[i][i] += RIDGE_LAMBDA;

    return solveLinearSystem(A, v);
}

function classifyFeeling(prediction) {
    if (prediction < -0.5) return -1;
    if (prediction > 0.5) return 1;
    return 0;
}

function trainComfortModel() {
    comfortModel = null;
    modelProblem = "";

    const data = profile.history.filter((s) => typeof s.feelsLike === "number");
    const temps = data.map((s) => s.feelsLike);
    const y = data.map((s) => FEELING_VALUE[s.feeling]);

    // 1. Enough and varied data?
    if (data.length < MIN_SAMPLES) {
        const missing = MIN_SAMPLES - data.length;
        modelProblem = `Rate ${missing} more run${missing > 1 ? "s" : ""} to train the regression model.`;
        return;
    }
    if (new Set(y).size < 2) {
        modelProblem = "All answers are the same, so the model can't find a trend yet.";
        return;
    }
    const range = Math.max(...temps) - Math.min(...temps);
    if (range < MIN_TEMP_RANGE) {
        modelProblem = `Your runs were all in very similar weather (${range.toFixed(1)}° range). ` +
            `Rate runs from at least ${MIN_TEMP_RANGE}° apart so the model can learn the effect of temperature.`;
        return;
    }

    // 2. Full model: temperature + wind
    let X = data.map((s) => features(s.feelsLike, s.wind ?? 10));
    let b = fitLeastSquares(X, y);
    let windUsed = true;

    // 3. Domain constraint: wind can't make you feel warmer → retrain with temperature only
    if (!b || b[2] > 0) {
        const bt = fitLeastSquares(X.map((row) => row.slice(0, 2)), y);
        b = bt ? [...bt, 0] : null;
        windUsed = false;
    }

    // 4. Warmer must feel hotter
    if (!b || b[1] < 0.1) {
        modelProblem = "The answers don't show a clear link between temperature and comfort yet.";
        return;
    }

    // 5. No extrapolation: the ideal temperature must be close to the observed data
    const ideal = -10 * (b[0] + b[2]) / b[1];          // at 10 km/h wind
    if (ideal < Math.min(...temps) - 5 || ideal > Math.max(...temps) + 5) {
        modelProblem = "The model's ideal temperature would be far outside the weather you've run in. " +
            "Rate a few more runs in different conditions.";
        return;
    }

    // Evaluation on the training data
    const predictions = X.map((row) => dot(row, b));
    const mean = y.reduce((a, c) => a + c, 0) / y.length;
    const ssTot = y.reduce((a, c) => a + (c - mean) ** 2, 0);
    const ssRes = y.reduce((a, c, i) => a + (c - predictions[i]) ** 2, 0);
    const correct = predictions.filter((p, i) => classifyFeeling(p) === y[i]).length;

    comfortModel = {
        b,
        n: data.length,
        r2: ssTot > 0 ? 1 - ssRes / ssTot : null,
        accuracy: correct / data.length,
        windUsed
    };
}

function predictFeeling(feelsLike, wind) {
    return dot(features(feelsLike, wind), comfortModel.b);
}

// Personal ideal "feels like" temperature for a given wind speed
function idealTempFor(wind = 10) {
    if (!comfortModel) return profile.idealTemp;

    const [b0, b1, b2] = comfortModel.b;
    const t = -10 * (b0 + b2 * wind / 10) / b1;
    return Math.min(30, Math.max(-10, t));
}

/*
 * LEARNING: stores the feedback as a training sample and retrains the model.
 * The weather of the hour when the user actually ran is used.
 * The simple rule (cold → +1.5°, hot → −1.5°) is kept as a fallback for the cold start.
 */
function learn(feeling) {
    if (!weatherData) {
        alert("Load a city first, so the planner knows the weather you ran in.");
        return;
    }

    const i = Number($("runHourSelect").value);
    const h = weatherData.hourly;
    const feels = h.apparent_temperature[i];

    if (feeling === "cold") profile.idealTemp += 1.5;
    else if (feeling === "hot") profile.idealTemp -= 1.5;
    else profile.idealTemp += (feels - profile.idealTemp) * 0.3;

    profile.idealTemp = Math.min(25, Math.max(-5, Math.round(profile.idealTemp * 10) / 10));

    profile.history.push({
        date: h.time[i],
        feelsLike: feels,
        wind: h.wind_speed_10m[i],
        feeling
    });
    profile.history = profile.history.slice(-50);

    saveProfile();
    onModelChanged(true);
}

// Demo data for the presentation: a runner who likes ~13 °C and feels colder in wind.
// A fixed random seed makes the demo give the same result every time.
function loadDemoData() {
    if (profile.history.length && !confirm("Replace your feedback history with demo data?")) return;

    let seed = 7;
    const random = () => {                     // small deterministic PRNG (mulberry32)
        seed = (seed + 0x6D2B79F5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    const samples = [];
    for (let k = 0; k < 16; k++) {
        const feelsLike = Math.round((-6 + random() * 30) * 10) / 10;
        const wind = Math.round(random() * 25);
        const comfort = (feelsLike - 13 - 0.3 * (wind - 10)) / 6 + (random() - 0.5) * 0.4;
        const value = classifyFeeling(comfort);
        samples.push({
            date: `demo-${k}`,
            feelsLike,
            wind,
            feeling: value < 0 ? "cold" : value > 0 ? "hot" : "ok",
            demo: true
        });
    }

    profile.history = samples;
    saveProfile();
    onModelChanged(true);
}

function onModelChanged(justLearned = false) {
    trainComfortModel();
    renderLearningStatus(justLearned);
    renderRunPlanner();
    updateWeeklyForecast();
}

/* =========================================================
   ACTION
   ========================================================= */

function renderAll() {
    updateCurrentWeather();
    drawChart();
    updateWeeklyForecast();
    renderRunPlanner();
    populateRunHourSelect();
    updateUnitButtons();
}

/* ---------- Units ---------- */

function convert(c) {
    if (currentUnit === "F") return c * 9 / 5 + 32;
    if (currentUnit === "K") return c + 273.15;
    return c;
}

function unitLabel() {
    return currentUnit === "K" ? "K" : `°${currentUnit}`;
}

function fmtTemp(c, digits = 0) {
    return `${convert(c).toFixed(digits)}${unitLabel()}`;
}

document.querySelectorAll(".units button").forEach((btn) => {
    btn.addEventListener("click", () => {
        currentUnit = btn.dataset.unit;
        localStorage.setItem("unit", currentUnit);
        updateUnitButtons();
        renderLearningStatus();
        if (weatherData) renderAll();
    });
});

function updateUnitButtons() {
    document.querySelectorAll(".units button").forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.unit === currentUnit);
    });
}

/* ---------- Run planner ---------- */

function timeLabel(i) {
    return weatherData.hourly.time[i].slice(11, 16);
}

function dayLabel(i) {
    const today = weatherData.current.time.slice(0, 10);
    const date = weatherData.hourly.time[i].slice(0, 10);
    if (date === today) return "today";

    const d = new Date(date + "T00:00");
    const t = new Date(today + "T00:00");
    const diffDays = Math.round((d - t) / 86400000);
    if (diffDays === 1) return "tomorrow";
    if (diffDays === -1) return "yesterday";
    return d.toLocaleDateString("en-US", { weekday: "long" });
}

function conditionsText(i) {
    const h = weatherData.hourly;
    return `feels like ${fmtTemp(h.apparent_temperature[i])}, ` +
        `${h.precipitation_probability[i] ?? 0}% rain, ` +
        `wind ${Math.round(h.wind_speed_10m[i])} km/h` +
        (h.is_day[i] === 1 ? `, UV ${h.uv_index[i] ?? 0}` : ", dark");
}

/* ---------- Google Calendar (ACTION) ---------- */

// "2026-11-21T18:00" -> "20261121T180000" (Google Calendar's format)
function toCalStamp(isoLocal) {
    return isoLocal.replace(/[-:]/g, "") + "00";
}

// Adds whole hours to an Open-Meteo local time string. Done with UTC math on
// the plain numbers so it handles midnight rollover and ignores the browser's
// own time zone.
function addHoursToLocal(isoLocal, hours) {
    const [d, t] = isoLocal.split("T");
    const [y, mo, da] = d.split("-").map(Number);
    const [h, mi] = t.split(":").map(Number);
    const dt = new Date(Date.UTC(y, mo - 1, da, h + hours, mi));
    const p = (n) => String(n).padStart(2, "0");
    return `${dt.getUTCFullYear()}${p(dt.getUTCMonth() + 1)}${p(dt.getUTCDate())}` +
           `T${p(dt.getUTCHours())}${p(dt.getUTCMinutes())}00`;
}

function buildCalendarUrl(best) {
    const startIso = weatherData.hourly.time[best.start];

    const details =
        `Best running window picked by Smart Run Planner (${best.score}/100 · ${verdict(best.score)}).\n` +
        `Conditions: ${conditionsText(best.start)}\n` +
        `Wear: ${clothingAdvice(best.start)}`;

    const params = new URLSearchParams({
        action: "TEMPLATE",
        text: "Run",
        dates: `${toCalStamp(startIso)}/${addHoursToLocal(startIso, profile.duration)}`,
        ctz: weatherData.timezone,   // the city's time zone, e.g. "Europe/Helsinki"
        details: details,
        location: currentCity === "My location" ? "" : currentCity
    });

    return `https://calendar.google.com/calendar/render?${params}`;
}

function addToGoogleCalendar(best) {
    window.open(buildCalendarUrl(best), "_blank", "noopener");
}

function renderRunPlanner() {
    if (!weatherData) return;

    const box = $("runRecommendation");
    const now = currentHourIndex();
    const end = Math.min(now + 24, weatherData.hourly.time.length);
    const windows = findBestWindows(now, end);

    renderScoreStrip(now, end, windows[0]);

    if (windows.length === 0) {
        box.innerHTML = `<p>No available hours in the next 24 hours. Change <strong>Available from / Must finish by</strong> below.</p>`;
        return;
    }

    const best = windows[0];
    const endIdx = best.start + profile.duration;
    const endTime = endIdx < weatherData.hourly.time.length ? timeLabel(endIdx) : "";
    const startText = best.start === now ? "Now" : `${capitalize(dayLabel(best.start))} ${timeLabel(best.start)}`;

    const nowScore = scoreHour(now).score;
    let compare = "";
    if (best.start !== now && nowScore !== null) {
        compare = `<p class="compare">Running right now scores <strong>${nowScore}/100</strong>. ` +
            `Waiting until ${timeLabel(best.start)} is <strong>+${best.score - nowScore} points</strong> better.</p>`;
    }

    const issues = best.reasons.length
        ? best.reasons.slice(0, 3).map((r) => `${r.text} (−${r.points})`).join(" · ")
        : "nothing, conditions are ideal for you!";

    const others = windows.slice(1)
        .map((w) => `${w.start === now ? "Now" : capitalize(dayLabel(w.start)) + " " + timeLabel(w.start)} (${w.score})`)
        .join(" · ");

    const warning = best.score < 40
        ? `<p class="warning">Not a great day for outdoor running. Consider the treadmill or a rest day.</p>`
        : "";

    box.innerHTML = `
        <div class="best-time">
            <div class="best-label">Best time to run</div>
            <div class="best-hours">${startText}${endTime ? "–" + endTime : ""}</div>
            <div class="score-badge" style="background:${scoreColor(best.score)}">
                ${best.score}/100 · ${verdict(best.score)}
            </div>
        </div>
        ${warning}
        ${compare}
        <p><strong>Conditions:</strong> ${conditionsText(best.start)}</p>
        <p><strong>What lowers the score:</strong> ${issues}</p>
        <p><strong>Wear:</strong> ${clothingAdvice(best.start)}</p>
        ${others ? `<p><strong>Other options:</strong> ${others}</p>` : ""}
        <button id="addToCalendarBtn" class="calendar-btn">Add to Google Calendar</button>
    `;

    $("addToCalendarBtn").addEventListener("click", () => addToGoogleCalendar(best));

    maybeNotify(best, now);
}

function renderScoreStrip(start, end, best) {
    const strip = $("scoreStrip");
    strip.innerHTML = "";

    for (let i = start; i < end; i++) {
        const { score, reasons } = scoreHour(i);
        const inBest = best && i >= best.start && i < best.start + profile.duration;

        const col = document.createElement("div");
        col.className = "score-col" + (inBest ? " best" : "");

        const bar = document.createElement("div");
        bar.className = "score-bar" + (score === null ? " unavailable" : "");
        bar.style.height = score === null ? "100%" : `${Math.max(score, 4)}%`;
        bar.style.background = score === null ? "" : scoreColor(score);

        col.title = score === null
            ? `${timeLabel(i)}: outside your available hours`
            : `${timeLabel(i)}: ${score}/100\n${conditionsText(i)}` +
              (reasons.length ? `\n− ${reasons.map((r) => r.text).join("\n− ")}` : "");

        const label = document.createElement("span");
        label.className = "score-hour";
        label.textContent = (i - start) % 3 === 0 ? timeLabel(i).slice(0, 2) : "";

        col.appendChild(bar);
        col.appendChild(label);
        strip.appendChild(col);
    }
}

function capitalize(s) {
    return s.charAt(0).toUpperCase() + s.slice(1);
}

/* ---------- Notifications ---------- */

notifyBtn.addEventListener("click", async () => {
    if (!("Notification" in window)) {
        alert("Your browser doesn't support notifications.");
        return;
    }

    const permission = await Notification.requestPermission();
    updateNotifyButton();

    if (permission === "granted") {
        lastNotifiedKey = "";
        new Notification("Smart Run Planner", {
            body: "Notifications are on. You'll get a message when a good running window is coming up."
        });
        renderRunPlanner();
    }
});

function updateNotifyButton() {
    if ("Notification" in window && Notification.permission === "granted") {
        notifyBtn.textContent = "Notifications are on";
        notifyBtn.disabled = true;
    }
}

// Sends a notification when a good window starts within the next 2 hours
function maybeNotify(best, now) {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    if (best.score < 60 || best.start - now > 2) return;

    const key = `${currentCity}-${weatherData.hourly.time[best.start]}`;
    if (key === lastNotifiedKey) return;
    lastNotifiedKey = key;

    const when = best.start === now ? "right now" : `at ${timeLabel(best.start)}`;
    new Notification(`Good time to run ${when}`, {
        body: `${currentCity}: ${best.score}/100. ${conditionsText(best.start)}. Wear: ${clothingAdvice(best.start)}.`
    });
}

// Re-check the forecast every 30 minutes
setInterval(() => {
    if (lastCoords) getWeather(lastCoords.lat, lastCoords.lon, true);
}, 30 * 60 * 1000);

/* ---------- Preferences ---------- */

function initSettings() {
    const from = $("fromHour");
    const to = $("toHour");

    for (let h = 0; h <= 23; h++) from.add(new Option(`${String(h).padStart(2, "0")}:00`, h));
    for (let h = 1; h <= 24; h++) to.add(new Option(`${String(h % 24).padStart(2, "0")}:00`, h));

    from.value = profile.fromHour;
    to.value = profile.toHour;
    $("durationSelect").value = profile.duration;
    $("darkOk").checked = profile.darkOk;

    const onChange = () => {
        let f = Number(from.value);
        let t = Number(to.value);

        if (t <= f) {                         // keep the range valid
            t = Math.min(24, f + 1);
            to.value = t;
        }

        profile.fromHour = f;
        profile.toHour = t;
        profile.duration = Number($("durationSelect").value);
        profile.darkOk = $("darkOk").checked;
        saveProfile();

        renderRunPlanner();
        updateWeeklyForecast();
    };

    [from, to, $("durationSelect"), $("darkOk")].forEach((el) => el.addEventListener("change", onChange));
}

/* ---------- Learning UI ---------- */

document.querySelectorAll(".feedback-buttons button").forEach((btn) => {
    btn.addEventListener("click", () => learn(btn.dataset.feel));
});

$("resetLearningBtn").addEventListener("click", () => {
    profile.idealTemp = DEFAULT_PROFILE.idealTemp;
    profile.history = [];
    saveProfile();
    onModelChanged();
});

$("demoDataBtn").addEventListener("click", loadDemoData);

// "When did you run?" — the last 24 hours (yesterday is available through past_days=1)
function populateRunHourSelect() {
    const select = $("runHourSelect");
    const previous = select.value;
    const now = currentHourIndex();

    select.innerHTML = "";
    for (let i = now; i >= Math.max(0, now - 24); i--) {
        const label = i === now ? "Just now" : `${capitalize(dayLabel(i))} ${timeLabel(i)}`;
        select.add(new Option(label, i));
    }
    if ([...select.options].some((o) => o.value === previous)) select.value = previous;
}

function renderLearningStatus(justLearned = false) {
    const n = profile.history.length;
    const demo = profile.history.some((s) => s.demo) ? " <em>(demo data)</em>" : "";
    const thanks = justLearned ? "<p>Model updated. Recommendations now use your new data.</p>" : "";
    let html;

    if (comfortModel) {
        const [b0, b1, b2] = comfortModel.b;
        const sign = (x) => (x < 0 ? "−" : "+");
        const r2 = comfortModel.r2 === null ? "–" : comfortModel.r2.toFixed(2);
        const windTerm = comfortModel.windUsed
            ? ` ${sign(b2)} ${Math.abs(b2 / 10).toFixed(3)}·wind`
            : "";
        const windNote = comfortModel.windUsed
            ? `<p>Your ideal running temperature: <strong>${fmtTemp(idealTempFor(0), 1)}</strong> with no wind,
                <strong>${fmtTemp(idealTempFor(20), 1)}</strong> with 20 km/h wind.</p>`
            : `<p>Your ideal running temperature: <strong>${fmtTemp(idealTempFor(10), 1)}</strong> (feels like).</p>
               <p class="hint">Wind was left out: in your data it didn't make runs feel colder yet.</p>`;
        const fewData = n < 12
            ? `<p class="hint">Few data points: metrics are measured on the training data and are approximate.</p>`
            : "";

        html = `
            <p><strong>Regression model</strong> trained on ${n} runs${demo}.</p>
            <p class="formula">feeling = ${b0.toFixed(2)} ${sign(b1)} ${Math.abs(b1 / 10).toFixed(3)}·T${windTerm}
                <span>(T = feels like °C${comfortModel.windUsed ? ", wind km/h" : ""}; −1 cold, 0 ok, +1 hot)</span></p>
            <p>R² = <strong>${r2}</strong> · accuracy on your answers: <strong>${Math.round(comfortModel.accuracy * 100)}%</strong></p>
            ${windNote}
            ${fewData}`;
    } else {
        html = `
            <p><strong>Rule-based mode</strong>${n ? ` (${n} run${n > 1 ? "s" : ""} rated${demo})` : ""}. ${modelProblem}</p>
            <p>Your ideal running temperature for now: <strong>${fmtTemp(profile.idealTemp, 1)}</strong> (feels like).</p>`;
    }

    $("learningStatus").innerHTML = thanks + html;
    renderModelChart();
}

/*
 * Scatter plot of the training data (feels like vs. feeling)
 * with the regression line at 10 km/h wind.
 */
function renderModelChart() {
    const box = $("modelChart");
    const data = profile.history.filter((s) => typeof s.feelsLike === "number");

    if (data.length === 0) {
        box.innerHTML = "";
        return;
    }

    const W = 600, H = 240, L = 50, R = 15, T = 15, B = 45;
    const temps = data.map((s) => s.feelsLike);
    const xMin = Math.floor((Math.min(...temps) - 3) / 5) * 5;
    const xMax = Math.ceil((Math.max(...temps) + 3) / 5) * 5;

    const sx = (t) => L + (t - xMin) / (xMax - xMin) * (W - L - R);
    const sy = (v) => T + (1.4 - v) / 2.8 * (H - T - B);

    const colors = { cold: "#64b5f6", ok: "#81c784", hot: "#e57373" };
    let svg = `<svg viewBox="0 0 ${W} ${H}" class="model-svg" role="img" aria-label="Training data and regression line">
        <defs><clipPath id="plotArea"><rect x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}"/></clipPath></defs>`;

    // grid + y labels
    [[1, "hot"], [0, "ok"], [-1, "cold"]].forEach(([v, label]) => {
        svg += `<line x1="${L}" x2="${W - R}" y1="${sy(v)}" y2="${sy(v)}" class="grid"/>
                <text x="${L - 6}" y="${sy(v) + 4}" text-anchor="end" class="axis">${label}</text>`;
    });

    // x labels (in the selected unit)
    for (let t = xMin; t <= xMax; t += 5) {
        svg += `<text x="${sx(t)}" y="${H - 26}" text-anchor="middle" class="axis">${Math.round(convert(t))}${unitLabel()}</text>`;
    }
    svg += `<text x="${(W + L) / 2}" y="${H - 6}" text-anchor="middle" class="axis">feels like temperature</text>`;

    // regression line + ideal temperature
    if (comfortModel) {
        const y1 = predictFeeling(xMin, 10);
        const y2 = predictFeeling(xMax, 10);
        svg += `<line x1="${sx(xMin)}" y1="${sy(y1)}" x2="${sx(xMax)}" y2="${sy(y2)}" class="reg-line" clip-path="url(#plotArea)"/>`;

        const ideal = idealTempFor(10);
        if (ideal >= xMin && ideal <= xMax) {
            svg += `<line x1="${sx(ideal)}" x2="${sx(ideal)}" y1="${T}" y2="${H - B}" class="ideal-line"/>
                    <text x="${sx(ideal) + 5}" y="${T + 12}" class="axis">ideal ${fmtTemp(ideal, 1)}</text>`;
        }
    }

    // data points (small vertical jitter so equal answers don't overlap)
    data.forEach((s, k) => {
        const jitter = ((k % 5) - 2) * 0.05;
        svg += `<circle cx="${sx(s.feelsLike)}" cy="${sy(FEELING_VALUE[s.feeling] + jitter)}" r="6"
                 fill="${colors[s.feeling]}" stroke="white" stroke-width="1.5">
                 <title>${fmtTemp(s.feelsLike, 1)}, wind ${s.wind ?? "?"} km/h: ${s.feeling}</title></circle>`;
    });

    box.innerHTML = svg + "</svg>";
}

/* ---------- Current weather ---------- */

function updateCurrentWeather() {
    if (!weatherData) return;

    const w = weatherData.current;

    $("temperature").textContent = fmtTemp(w.temperature_2m, 1);
    $("feelsLike").textContent = `Feels like: ${fmtTemp(w.apparent_temperature, 1)}`;
    $("humidity").textContent = `Humidity: ${w.relative_humidity_2m}%`;
    $("wind").textContent = `Wind: ${w.wind_speed_10m} km/h`;
    $("weatherIcon").innerHTML = getWeatherIcon(w.weather_code, w.is_day === 1);

    changeTheme(w.weather_code);
}

function svgIcon(inner) {
    return `<svg viewBox="0 0 24 24" aria-hidden="true">${inner}</svg>`;
}

function getWeatherIcon(code, isDay = true) {
    const sun = '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M5.3 18.7l1.8-1.8M16.9 7.1l1.8-1.8"/>';
    const moon = '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>';
    const cloud = '<path d="M7 19h10a4 4 0 0 0 .5-7.97A5.5 5.5 0 0 0 7 11.5 3.75 3.75 0 0 0 7 19z"/>';
    const cloudHigh = '<path d="M7 15h10a4 4 0 0 0 .5-7.97A5.5 5.5 0 0 0 7 7.5 3.75 3.75 0 0 0 7 15z"/>';
    if (code === 0) return svgIcon(isDay ? sun : moon);
    if (code <= 2) return svgIcon('<circle cx="8" cy="8" r="2.6"/><path d="M8 2.5V4M2.5 8H4M4.1 4.1l1 1M11.9 4.1l-1 1"/><g transform="translate(2.5 2.5) scale(.9)">' + cloud + '</g>');
    if (code === 3) return svgIcon(cloud);
    if (code === 45 || code === 48) return svgIcon('<path d="M4 8h16M3 12h18M5 16h14M8 20h8"/>');
    if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return svgIcon(cloudHigh + '<path d="M8 18l-1 2.5M12 18l-1 2.5M16 18l-1 2.5"/>');
    if ((code >= 71 && code <= 77) || code === 85 || code === 86) return svgIcon(cloudHigh + '<path stroke-width="2.4" d="M8 18.5v.01M12 20v.01M16 18.5v.01"/>');
    if (code >= 95) return svgIcon(cloudHigh + '<path d="M12.5 14l-2.5 3.5h3L10.5 21"/>');
    return svgIcon(cloud);
}

function changeTheme(code) {
    document.body.classList.remove("sunny", "cloudy", "rainy", "snowy", "storm");

    let theme = "cloudy";
    if (code <= 1) theme = "sunny";
    else if (code <= 3 || code === 45 || code === 48) theme = "cloudy";
    else if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) theme = "rainy";
    else if ((code >= 71 && code <= 77) || code === 85 || code === 86) theme = "snowy";
    else if (code >= 95) theme = "storm";

    document.body.classList.add(theme);
}

/* ---------- Charts & weekly ---------- */

function drawChart() {
    if (!weatherData) return;

    const start = currentHourIndex();
    const h = weatherData.hourly;

    const labels = h.time.slice(start, start + 24).map((t) => t.slice(11, 16));
    const temperatures = h.temperature_2m.slice(start, start + 24).map((c) => Number(convert(c).toFixed(1)));

    $("chart").innerHTML = "";

    new frappe.Chart("#chart", {
        title: `Temperature (${unitLabel()})`,
        data: { labels, datasets: [{ values: temperatures }] },
        type: "line",
        height: 250,
        colors: ["#e53935"]
    });
}

function updateWeeklyForecast() {
    if (!weatherData) return;

    const daily = weatherData.daily;
    const hourly = weatherData.hourly;
    const now = currentHourIndex();
    const container = document.querySelector(".week-container");

    container.innerHTML = "";

    const today = weatherData.current.time.slice(0, 10);

    for (let i = 0; i < daily.time.length; i++) {

        if (daily.time[i] < today) continue;      // skip yesterday (past_days=1)

        // Fix: "2026-11-21" alone is parsed as UTC; add a time to use local time
        const weekday = new Date(daily.time[i] + "T00:00").toLocaleDateString("en-US", { weekday: "short" });

        // Best running window of this day
        const first = hourly.time.findIndex((t) => t.startsWith(daily.time[i]));
        const last = hourly.time.findLastIndex((t) => t.startsWith(daily.time[i])) + 1;
        const [best] = findBestWindows(Math.max(first, now), last, 1);

        const runInfo = best
            ? `<div class="day-run" style="background:${scoreColor(best.score)}">${timeLabel(best.start)} · ${best.score}</div>`
            : `<div class="day-run none">–</div>`;

        container.innerHTML += `
            <div class="day-card">
                <h3>${weekday}</h3>
                <div class="weather-icon">${getWeatherIcon(daily.weather_code[i])}</div>
                <p><strong>${fmtTemp(daily.temperature_2m_max[i])}</strong></p>
                <p>${fmtTemp(daily.temperature_2m_min[i])}</p>
                ${runInfo}
            </div>
        `;
    }
}

/* ---------- Favorites ---------- */

favoriteBtn.addEventListener("click", addFavorite);

function getFavorites() {
    try {
        return JSON.parse(localStorage.getItem("favorites")) || [];
    } catch {
        return [];
    }
}

function addFavorite() {
    if (currentCity === "") return;

    const favorites = getFavorites();
    if (!favorites.includes(currentCity)) favorites.push(currentCity);

    localStorage.setItem("favorites", JSON.stringify(favorites));
    displayFavorites();
}

function displayFavorites() {
    const container = $("favoritesList");
    let favorites = getFavorites();

    container.innerHTML = "";

    if (favorites.length === 0) {
        container.innerHTML = "<p>No favorite cities yet.</p>";
        return;
    }

    favorites.forEach((city) => {
        const wrapper = document.createElement("div");
        wrapper.className = "favorite-item";

        const cityButton = document.createElement("button");
        cityButton.textContent = city;
        cityButton.onclick = () => {
            cityInput.value = city;
            getCoordinates(city);
        };

        const deleteButton = document.createElement("button");
        deleteButton.textContent = "×";
        deleteButton.className = "delete-btn";
        deleteButton.onclick = () => {
            favorites = favorites.filter((f) => f !== city);
            localStorage.setItem("favorites", JSON.stringify(favorites));
            displayFavorites();
        };

        wrapper.appendChild(cityButton);
        wrapper.appendChild(deleteButton);
        container.appendChild(wrapper);
    });
}

/* ---------- Start ---------- */

initSettings();
displayFavorites();
trainComfortModel();
renderLearningStatus();
updateUnitButtons();
updateNotifyButton();

// Autonomous start: load the last used city (or the first favorite) automatically
const startCity = localStorage.getItem("lastCity") || getFavorites()[0];
if (startCity) {
    cityInput.value = startCity;
    getCoordinates(startCity);
}
