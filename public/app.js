// The checkout page: sends the payment, then polls its status until it settles.
// In the demo it also drives the pretend phone, which talks to the fake Daraja.

const ORDER = { amount: 1, accountReference: "Order1042", description: "Coffee" };
const POLL_MS = 2000;

const $ = (id) => document.getElementById(id);
const form = $("pay");
const phoneInput = $("phone");
const phoneError = $("phone-error");
const payButton = $("pay-button");
const statusBox = $("status");

const TITLES = {
  pending: "Waiting for your PIN",
  paid: "Paid",
  cancelled: "Cancelled",
  timed_out: "No answer",
  failed: "Not paid",
  review: "Checking your payment",
};

let polling;

function showStatus(payment) {
  statusBox.hidden = false;
  statusBox.dataset.state = payment.status;
  $("status-title").textContent = TITLES[payment.status] ?? payment.status;
  $("status-text").textContent = payment.detail ? `${payment.message} ${payment.detail}` : payment.message;
  const paid = payment.status === "paid" && payment.receipt;
  $("status-facts").hidden = !paid;
  if (paid) {
    $("receipt").textContent = payment.receipt;
    $("paid-from").textContent = payment.phone;
  }
  const finished = !["pending", "review"].includes(payment.status);
  $("again").hidden = !finished || payment.status === "paid";
  form.hidden = true; // "Try again" brings it back.
}

function showError(message) {
  phoneError.textContent = message;
  phoneError.hidden = false;
  phoneInput.setAttribute("aria-invalid", "true");
  phoneInput.focus();
}

async function poll(id) {
  clearTimeout(polling);
  try {
    const response = await fetch(`/payments/${id}`, { cache: "no-store" });
    if (response.ok) {
      const payment = await response.json();
      showStatus(payment);
      // A payment held for review can still settle, if the callback turns up late.
      if (payment.status === "pending" || payment.status === "review") polling = setTimeout(() => poll(id), POLL_MS);
      return;
    }
  } catch {
    // A dropped connection: keep trying.
  }
  polling = setTimeout(() => poll(id), POLL_MS * 2);
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  phoneError.hidden = true;
  phoneInput.removeAttribute("aria-invalid");
  if (!phoneInput.value.trim()) return showError("Enter the phone number to send the prompt to.");
  payButton.disabled = true;
  payButton.textContent = "Sending…";
  try {
    const response = await fetch("/payments", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({ ...ORDER, phone: phoneInput.value }),
    });
    const body = await response.json();
    if (response.status === 400 || response.status === 429) return showError(body.error);
    if (!response.ok) {
      showStatus(body.payment ?? { status: "failed", message: body.error });
      if (body.payment) $("status-text").textContent = body.error;
      if (["pending", "review"].includes(body.payment?.status)) poll(body.payment.id);
      return;
    }
    showStatus(body);
    poll(body.id);
  } catch {
    showError("Couldn't reach the shop. Check your connection and try again.");
  } finally {
    payButton.disabled = false;
    payButton.textContent = "Send the M-Pesa prompt";
  }
});

$("again").addEventListener("click", () => {
  clearTimeout(polling);
  statusBox.hidden = true;
  form.hidden = false;
  phoneInput.focus();
});

// The pretend phone (demo only).
const demo = document.body.dataset.demoPhone;
if (demo) {
  const phone = $("demo-phone");
  phone.hidden = false;
  let current;
  const refresh = async () => {
    try {
      const prompts = await (await fetch(`${demo}/phone/prompts`, { cache: "no-store" })).json();
      const prompt = prompts.at(-1);
      if (prompt?.checkoutRequestId !== current?.checkoutRequestId) {
        current = prompt;
        $("idle").hidden = Boolean(prompt);
        $("prompt").hidden = !prompt;
        if (prompt) {
          $("prompt-text").textContent =
            `Do you want to pay KES ${prompt.amount} to KIBANDA COFFEE, account ${prompt.accountReference}?`;
        }
      }
    } catch {
      // The demo server stopped.
    }
    setTimeout(refresh, 1000);
  };
  phone.addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-action]");
    if (!button || !current) return;
    const checkoutRequestId = current.checkoutRequestId;
    current = undefined;
    $("prompt").hidden = true;
    $("idle").hidden = false;
    $("idle").textContent = "Answered. Waiting for the next prompt.";
    await fetch(`${demo}/phone/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ checkoutRequestId, action: button.dataset.action }),
    });
  });
  refresh();
}
