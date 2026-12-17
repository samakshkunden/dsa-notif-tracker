// Deploy to Netlify with `npm install web-push` and add to netlify.toml:
// [functions."send-reminders"]
// schedule = "0 11,15,17 * * *"
const webpush = require("web-push");

exports.handler = async () => {
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) {
    return { statusCode: 500, body: "Missing VAPID keys in Netlify environment variables." };
  }

  webpush.setVapidDetails(
    "mailto:sam@example.com",
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );

  const subRaw = process.env.SAM_PUSH_SUBSCRIPTION_JSON;
  if (!subRaw) {
    return { statusCode: 200, body: "No push subscription registered yet." };
  }

  const subscription = JSON.parse(subRaw);
  const istHour = (new Date().getUTCHours() + 5) % 24;

  const payload =
    istHour >= 22
      ? {
          title: "🔥 Streak Rescue — Sam DSA Lockin",
          body: "Don't break the chain! Log 15m or mark today's actual minutes to reflow cleanly.",
          tag: "streak-rescue"
        }
      : istHour >= 20
      ? {
          title: "⏱ Evening Streak Check",
          body: "Your 2-hour Striver A2Z window is open. Knock out 1 task now!",
          tag: "evening-check"
        }
      : {
          title: "Sam DSA Lockin",
          body: "Afternoon nudge: start your 120m sprint timer when ready.",
          tag: "afternoon-nudge"
        };

  await webpush.sendNotification(subscription, JSON.stringify(payload));
  return { statusCode: 200, body: "Reminder push dispatched." };
};