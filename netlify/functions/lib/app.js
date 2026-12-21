import { Router } from "./router.js";

import * as configHandler from "./handlers/config.js";
import * as authHandler from "./handlers/auth.js";
import * as profileHandler from "./handlers/profile.js";
import * as dashboardHandler from "./handlers/dashboard.js";
import * as quizzesHandler from "./handlers/quizzes.js";
import * as sessionsHandler from "./handlers/sessions.js";
import * as attemptsHandler from "./handlers/attempts.js";
import * as resultsHandler from "./handlers/results.js";
import * as safetyHandler from "./handlers/safety.js";
import * as secretWordsHandler from "./handlers/secret-words.js";

export function createApp() {
  const router = new Router();

  // ---------------------------------------------------------------- public
  router.add("GET", "/api/config", configHandler.getConfig, { public: true });
  router.add("POST", "/api/login", authHandler.login, { public: true });
  router.add("POST", "/api/register", authHandler.register, { public: true });

  // ---------------------------------------------------------------- profile
  router.add("GET", "/api/profile", profileHandler.getProfile);
  router.add("PATCH", "/api/profile", profileHandler.updateProfile);

  // ---------------------------------------------------------------- admin
  router.add("GET", "/api/dashboard", dashboardHandler.getDashboard, { admin: true });

  router.add("GET", "/api/quizzes", quizzesHandler.listQuizzes, { admin: true });
  router.add("POST", "/api/quizzes", quizzesHandler.createQuiz, { admin: true });
  router.add("GET", "/api/quizzes/:id", quizzesHandler.getQuiz, { admin: true });
  router.add("PUT", "/api/quizzes/:id", quizzesHandler.updateQuiz, { admin: true });
  router.add("DELETE", "/api/quizzes/:id", quizzesHandler.deleteQuiz, { admin: true });
  router.add("POST", "/api/quizzes/:id/publish", quizzesHandler.publishQuiz, { admin: true });

  router.add("GET", "/api/sessions", sessionsHandler.listSessions, { admin: true });
  router.add("POST", "/api/sessions", sessionsHandler.createSession, { admin: true });
  // Static segment before :id route
  router.add("GET", "/api/sessions/available", sessionsHandler.availableSessions);
  router.add("GET", "/api/sessions/:id", sessionsHandler.getSession, { admin: true });
  router.add("PATCH", "/api/sessions/:id/open", sessionsHandler.openSession, { admin: true });
  router.add("PATCH", "/api/sessions/:id/close", sessionsHandler.closeSession, { admin: true });
  router.add("PATCH", "/api/sessions/:id/cancel", sessionsHandler.cancelSession, { admin: true });
  router.add("GET", "/api/sessions/:id/participants", sessionsHandler.getSessionParticipants, { admin: true });

  // ---------------------------------------------------------------- attempts
  router.add("POST", "/api/attempts/start", attemptsHandler.startAttempt);
  router.add("GET", "/api/attempts/:id", attemptsHandler.getAttempt);
  router.add("PUT", "/api/attempts/:id/answers", attemptsHandler.saveAttemptAnswers);
  router.add("POST", "/api/attempts/:id/submit", attemptsHandler.submitAttempt);

  // ---------------------------------------------------------------- results
  router.add("GET", "/api/results", resultsHandler.listResults);
  router.add("GET", "/api/results/:id", resultsHandler.getResult);

  // ---------------------------------------------------------------- safety
  // Participant safety check-in and explicit, time-boxed location sharing.
  router.add("GET", "/api/safety/me", safetyHandler.getMySafety);
  router.add("POST", "/api/safety/share/start", safetyHandler.startShare);
  router.add("POST", "/api/safety/share/location", safetyHandler.updateLocation);
  router.add("POST", "/api/safety/share/stop", safetyHandler.stopShare);
  router.add("POST", "/api/safety/checkin", safetyHandler.checkin);
  router.add("GET", "/api/safety/overview", safetyHandler.getSafetyOverview, { admin: true });

  // ---------------------------------------------------------------- secret words
  // Participant: shared bank, revealed letter boxes, rewards and sentence guess.
  router.add("GET", "/api/secret-words/me", secretWordsHandler.getMyState);
  router.add("POST", "/api/secret-words/rewards/:id/claim", secretWordsHandler.claimReward);
  router.add("POST", "/api/secret-words/guess", secretWordsHandler.guessSentence);

  // Admin: groups, secret sentences and admin-assigned members.
  router.add("GET", "/api/secret-words/groups", secretWordsHandler.listGroups, { admin: true });
  router.add("POST", "/api/secret-words/groups", secretWordsHandler.createGroup, { admin: true });
  router.add("PUT", "/api/secret-words/groups/:id", secretWordsHandler.updateGroup, { admin: true });
  router.add("DELETE", "/api/secret-words/groups/:id", secretWordsHandler.deleteGroup, { admin: true });
  router.add("POST", "/api/secret-words/groups/:id/members", secretWordsHandler.addMember, { admin: true });
  router.add("DELETE", "/api/secret-words/groups/:id/members/:userId", secretWordsHandler.removeMember, { admin: true });

  return (req, context) => router.handle(req, context);
}
