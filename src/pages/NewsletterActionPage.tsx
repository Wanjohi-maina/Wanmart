import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import PolicyPage from "../components/PolicyPage";
import { supabase } from "../lib/supabaseClient";

type Mode = "confirm" | "unsubscribe";
type Phase = "ready" | "busy" | "done" | "already" | "invalid" | "error";

const COPY: Record<
  Mode,
  { title: string; intro: string; button: string; busy: string; done: string }
> = {
  confirm: {
    title: "Confirm your subscription",
    intro:
      "Press the button to confirm that you want updates on new arrivals and occasional offers.",
    button: "Yes, subscribe me",
    busy: "Confirming...",
    done: "You're subscribed. Thanks for joining. You can unsubscribe at any time from the link in our emails.",
  },
  unsubscribe: {
    title: "Unsubscribe",
    intro:
      "Press the button to stop receiving our newsletter. You will still get emails about your orders.",
    button: "Unsubscribe me",
    busy: "Unsubscribing...",
    done: "You've been unsubscribed. We won't send you any more newsletters.",
  },
};

export default function NewsletterActionPage({ mode }: { mode: Mode }) {
  const copy = COPY[mode];

  // The link keeps its code after the # so it is not sent to any server.
  const [token] = useState(() =>
    new URLSearchParams(window.location.hash.replace(/^#/, "")).get("t"),
  );
  const [phase, setPhase] = useState<Phase>(token ? "ready" : "invalid");

  useEffect(() => {
    // Keep the code out of the address bar once it has been read.
    if (window.location.hash) {
      window.history.replaceState(
        null,
        "",
        window.location.pathname + window.location.search,
      );
    }
  }, []);

  async function handleClick() {
    if (!token) return;

    setPhase("busy");

    const { data, error } =
      mode === "confirm"
        ? await supabase.rpc("confirm_newsletter", { p_token: token })
        : await supabase.rpc("unsubscribe_newsletter", { p_token: token });

    if (error) {
      setPhase("error");
      return;
    }

    if (data === "invalid") setPhase("invalid");
    else if (data === "already") setPhase("already");
    else setPhase("done");
  }

  return (
    <PolicyPage title={copy.title}>
      {(phase === "ready" || phase === "busy") && (
        <>
          <p>{copy.intro}</p>
          <button
            type="button"
            onClick={handleClick}
            disabled={phase === "busy"}
            className="rounded-full bg-orange-600 px-6 py-3 text-base font-medium text-white transition-colors hover:bg-orange-700 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {phase === "busy" ? copy.busy : copy.button}
          </button>
        </>
      )}

      {phase === "done" && <p role="status">{copy.done}</p>}

      {phase === "already" && (
        <p role="status">You're already subscribed. Nothing more to do.</p>
      )}

      {phase === "invalid" && (
        <p role="alert">
          This link is not valid any more. If you want to subscribe, use the
          form on our home page.
        </p>
      )}

      {phase === "error" && (
        <p role="alert" className="text-red-600">
          Something went wrong. Please try again in a moment.
        </p>
      )}

      <p>
        <Link to="/" className="text-orange-600 underline">
          Back to the shop
        </Link>
      </p>
    </PolicyPage>
  );
}