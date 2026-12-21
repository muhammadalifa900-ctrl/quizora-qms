/* ==========================================================================
   RecliumQuiz — Auth page controller (login / register)
   ========================================================================== */
import {
  adoptSessionFromUrl,
  ApiError,
  authErrorFromUrl,
  clearSession,
  dashboardPath,
  errorMessage,
  fetchProfile,
  getStoredSession,
  signIn,
  signUp,
} from "./api.js";
import { $, $$, setButtonLoading } from "./ui.js";
import { icon } from "./icons.js";

const heading = $("#authHeading");
const subheading = $("#authSubheading");
const tabLogin = $("#tabLogin");
const tabRegister = $("#tabRegister");
const loginForm = $("#loginForm");
const registerForm = $("#registerForm");
const alertBox = $("#authAlert");
const loginSubmit = $("#loginSubmit");
const registerSubmit = $("#registerSubmit");
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_RE = /^[a-z0-9][a-z0-9._]{1,28}[a-z0-9]$/;
const USERNAME_ERROR =
  "Username 3–30 karakter: huruf kecil, angka, titik, atau garis bawah, serta diawali dan diakhiri huruf/angka.";

let activeTab = "login";

function showAlert(type, message) {
  const icons = { error: "x-circle", success: "check-circle", info: "info" };
  alertBox.className = `auth-alert show ${type}`;
  alertBox.innerHTML = `${icon(icons[type] || "info")}<span></span>`;
  alertBox.querySelector("span").textContent = message;
}

function clearAlert() {
  alertBox.className = "auth-alert";
  alertBox.innerHTML = "";
}

function setTab(tab, { focus = false } = {}) {
  activeTab = tab;
  const isLogin = tab === "login";
  tabLogin.setAttribute("aria-selected", String(isLogin));
  tabRegister.setAttribute("aria-selected", String(!isLogin));
  loginForm.classList.toggle("hidden", !isLogin);
  registerForm.classList.toggle("hidden", isLogin);
  heading.textContent = isLogin ? "Selamat datang kembali" : "Buat akun peserta";
  subheading.textContent = isLogin
    ? "Masuk untuk melanjutkan ke dashboard Anda."
    : "Daftar sekali, lalu langsung ikuti sesi quiz yang tersedia.";
  clearAlert();
  const firstField = isLogin ? $("#loginIdentifier") : $("#registerName");
  if (focus) firstField.focus();
}

async function goToDashboard() {
  try {
    const profile = await fetchProfile();
    location.replace(dashboardPath(profile.role));
    return true;
  } catch {
    return false;
  }
}

/* Password visibility toggles */
$$("[data-toggle-password]").forEach((button) => {
  button.addEventListener("click", () => {
    const input = document.getElementById(button.dataset.togglePassword);
    if (!input) return;
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    button.setAttribute("aria-label", show ? "Sembunyikan kata sandi" : "Tampilkan kata sandi");
    button.setAttribute("aria-pressed", String(show));
  });
});

/* Tabs */
tabLogin.addEventListener("click", () => setTab("login", { focus: true }));
tabRegister.addEventListener("click", () => setTab("register", { focus: true }));

/* Login — accepts username or email */
loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearAlert();
  const identifier = $("#loginIdentifier").value.trim();
  const password = $("#loginPassword").value;

  if (!identifier) return showAlert("error", "Username atau email wajib diisi.");
  if (identifier.includes("@")) {
    if (!EMAIL_RE.test(identifier)) return showAlert("error", "Format email tidak valid.");
  } else if (!USERNAME_RE.test(identifier.toLowerCase())) {
    return showAlert("error", USERNAME_ERROR);
  }
  if (!password) return showAlert("error", "Kata sandi wajib diisi.");

  setButtonLoading(loginSubmit, true, "Memverifikasi...");
  try {
    await signIn(identifier, password);
    const ok = await goToDashboard();
    if (!ok) {
      clearSession();
      showAlert("error", "Akun berhasil masuk, tetapi profil tidak ditemukan. Hubungi administrator.");
      setButtonLoading(loginSubmit, false);
    }
  } catch (err) {
    showAlert("error", errorMessage(err));
    setButtonLoading(loginSubmit, false);
  }
});

/* Register — email is still required, plus a self-chosen username */
registerForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearAlert();
  const fullName = $("#registerName").value.trim();
  const username = $("#registerUsername").value.trim().toLowerCase();
  const email = $("#registerEmail").value.trim();
  const password = $("#registerPassword").value;
  const confirm = $("#registerConfirm").value;

  if (fullName.length < 2) return showAlert("error", "Nama lengkap minimal 2 karakter.");
  if (!username) return showAlert("error", "Username wajib diisi.");
  if (!USERNAME_RE.test(username)) return showAlert("error", USERNAME_ERROR);
  if (!EMAIL_RE.test(email)) return showAlert("error", "Format email tidak valid.");
  if (password.length < 8) return showAlert("error", "Kata sandi minimal 8 karakter.");
  if (password !== confirm) return showAlert("error", "Konfirmasi kata sandi tidak cocok.");

  setButtonLoading(registerSubmit, true, "Membuat akun...");
  try {
    const result = await signUp({ email, password, fullName, username });
    if (result.session) {
      const ok = await goToDashboard();
      if (!ok) {
        clearSession();
        setTab("login");
        $("#loginIdentifier").value = username;
        showAlert("success", "Akun berhasil dibuat. Silakan masuk.");
      }
      return;
    }
    registerForm.reset();
    setTab("login");
    $("#loginIdentifier").value = username;
    showAlert("success", "Akun berhasil dibuat. Silakan masuk menggunakan username dan kata sandi Anda.");
    $("#loginPassword").focus();
  } catch (err) {
    if (err instanceof ApiError && err.code === "EMAIL_TAKEN") {
      setTab("login");
      $("#loginIdentifier").value = email;
      showAlert("error", err.message);
    } else if (err instanceof ApiError && err.code === "USERNAME_TAKEN") {
      showAlert("error", err.message);
      $("#registerUsername").focus();
      $("#registerUsername").select();
    } else {
      showAlert("error", errorMessage(err));
    }
  } finally {
    setButtonLoading(registerSubmit, false);
  }
});

/* Boot */
(async function init() {
  const params = new URLSearchParams(location.search);
  const reason = params.get("reason");
  const tab = params.get("tab");

  // Handle Supabase confirmation redirects (tokens or errors in the URL hash).
  const hashError = authErrorFromUrl();
  const adopted = adoptSessionFromUrl();

  if (adopted || getStoredSession()) {
    setButtonLoading(loginSubmit, true, "Memeriksa sesi...");
    const ok = await goToDashboard();
    if (!ok) {
      clearSession();
      setButtonLoading(loginSubmit, false);
    } else {
      return;
    }
  }

  if (tab === "register") {
    setTab("register");
  } else {
    setTab("login");
  }

  if (hashError) {
    showAlert("error", "Tautan verifikasi email tidak valid atau sudah kedaluwarsa. Silakan masuk atau daftar ulang.");
  } else if (reason === "expired") {
    showAlert("info", "Sesi Anda telah berakhir. Silakan masuk kembali.");
  } else if (reason === "loggedout") {
    showAlert("success", "Anda telah keluar dari akun.");
  } else if (activeTab === "login" && !hashError) {
    $("#loginIdentifier").focus();
  }
})();
