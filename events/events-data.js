/*
 * DOMO CAFE EVENTS — the one file that feeds the events page (/events/: Upcoming, calendar,
 * Past), the "Next up" block on the home page, and the /domoween/ page.
 * ------------------------------------------------------------------------------
 * To add an event, copy the example below, remove the leading // from each line,
 * and fill it in. Keep the quotes and commas. Times are Buena Park time (Pacific).
 *
 *   date:        "YYYY-MM-DD"  (required unless the event repeats; see `repeat`)
 *   startTime:   "HH:MM" 24-hour, e.g. "18:30" for 6:30pm. Leave "" for an all-day event.
 *   endTime:     "HH:MM" or "". Without an end time, calendar invites default to 1 hour.
 *   title:       short name (required)
 *   description: one or two sentences
 *   link:        optional URL for details/RSVP, e.g. "https://www.instagram.com/domokuncafe"
 *   linkLabel:   button text for the link, e.g. "RSVP"
 *   series:      optional group name, e.g. "Domoween" or "Community Tuesday"
 *   repeat:      optional, for a weekly listing instead of `date`:
 *                { days: ["Mon", "Tue", "Wed", "Thu", "Fri"], from: "YYYY-MM-DD", until: "YYYY-MM-DD" }
 *                It shows on every matching day in the calendar grid, but as ONE card in the lists,
 *                and its calendar invite repeats weekly until the `until` date.
 *                Leave `until` off for an ongoing listing (no end date is invented).
 *   art:         optional official Domo art for the card (Domoween events only), one of:
 *                wc_44_frankenstein, wc_40_mummy, wc_41_jack-o-lantern, wc_43_witch-broom,
 *                wc_53_mr-usagi-pumpkin-mask, tashanna_pumpkin-head
 *   toastSlug:   the Toast Events slug. The card links to
 *                https://toast.app/r/domo-cafe-8340-la-palma-avenue/events/<toastSlug>
 *                and shows the ticket button only while the event is upcoming and a slug is set.
 *                (`link` still works for non-Toast links, e.g. "/#domo-hour-menu".)
 *   ticketPrice: optional ticket price in dollars BEFORE any mandatory charge, e.g. 50.
 *                How it is shown is set once in DOMO_EVENT_PRICING below.
 *   mandatoryChargePct: optional per-event override of DOMO_EVENT_PRICING.mandatoryChargePct.
 *   archived:    true forces the event into "Past" (no ticket button). Events also move to
 *                "Past" on their own the day after they happen.
 *   tbd:         list of fields still to be confirmed, e.g. ["time", "price", "description"].
 *                Shows a "Details coming soon" note on the card.
 *   image:       optional site path for official art on the calendar card, e.g.
 *                "/assets/events/sip-and-paint.png". Leave "" until the file is in
 *                the repo. The card shows an image only when this is set — no
 *                placeholder. Do not point it at generated art.
 *
 * Only add real, confirmed events. Copy can talk about Domo but must never quote him
 * saying anything except "Domo". Keep it cute-spooky and family-appropriate.
 */
/*
 * TICKET PRICE DISPLAY — one setting for every event card.
 *   mode "all-in":   shows ONE price per guest that already includes the mandatory charge
 *                    (California all-in pricing, SB 478). Example: $50 + 20% shows "$60 per guest".
 *   mode "gratuity": shows the ticket price plus a separate line, e.g.
 *                    "$50 per guest + 20% gratuity — goes to staff".
 * OPEN DECISION FOR IZZY: which mode to use, and the percent. Default is "all-in".
 * {pct} in the text below is replaced with the percent.
 */
window.DOMO_EVENT_PRICING = {
  mode: "all-in",                 // "all-in" or "gratuity"
  mandatoryChargePct: 20,         // default percent; an event can override with mandatoryChargePct
  allInSuffix: "per guest, all-in",
  allInNote: "Includes the {pct}% service charge that goes to our staff.",
  gratuitySuffix: "per guest",
  gratuityLabel: "+ {pct}% gratuity — goes to staff",
  tbdLabel: "Price coming soon"
};

window.DOMO_EVENTS = {

  // Friendly message for a month that has no events posted yet.
  comingSoon: {
    "2026-10": "More October events are coming soon! Follow @domokuncafe on Instagram, TikTok and Facebook for announcements."
  },

  events: [
    {
      // Archived: Halloween night has passed. Shows under "Past" with no ticket button.
      date: "2026-10-31",
      startTime: "19:30",
      endTime: "21:00",
      title: "Spooky Dinner with Domo",
      description: "A private ticketed Halloween dinner with Domo.",
      toastSlug: "dine-with-domo",
      linkLabel: "Get tickets",
      archived: true,
      art: "wc_41_jack-o-lantern"
    },
    {
      title: "Domo Hour",
      description: "Domo Hour is our daily happy hour in Buena Park and runs every day 3–6 PM. For a limited time, Domo Hour is now available on weekends too! Not available on holidays or during special events.",
      startTime: "15:00",
      endTime: "18:00",
      // Weekdays from the Nov 9, 2026 relaunch. Weekends start Friday, Nov 13, 2026.
      // Nov 9–12 has no weekend, so one every-day listing from Nov 9 is the same calendar.
      repeat: { days: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], from: "2026-11-09" },
      link: "/#domo-hour-menu",
      linkLabel: "See the Domo Hour menu"
    },
    {
      // Archived: Black Friday, November 27, 2026, 9:00 PM Pacific. Shows under "Past".
      date: "2026-11-27",
      startTime: "21:00",
      endTime: "",
      title: "Black Friday Sip & Paint",
      series: "Domo After Dark",
      description: "A Black Friday sip and paint evening at Domo Cafe.",
      toastSlug: "",
      archived: true,
      image: ""
    },
    {
      // Tuesday, December 22, 2026. TIME, PRICE AND DESCRIPTION ARE TBD — waiting on Izzy.
      // When confirmed: set startTime/endTime, ticketPrice, description and toastSlug
      // (the ticket button stays hidden until toastSlug is set), then remove "tbd".
      date: "2026-12-22",
      startTime: "",
      endTime: "",
      title: "Domo's Birthday: Domo After Dark",
      series: "Domo After Dark",
      description: "Celebrate Domo's birthday at Domo Cafe. Details coming soon.",
      toastSlug: "",            // PLACEHOLDER: Toast Events slug, e.g. "domo-after-dark"
      linkLabel: "Get tickets",
      ticketPrice: null,        // PLACEHOLDER: ticket price in dollars, before the mandatory charge
      tbd: ["time", "price", "description"],
      image: ""
    },

    // {
    //   date: "2026-10-00",
    //   startTime: "18:00",
    //   endTime: "20:00",
    //   title: "Event name",
    //   description: "What guests can expect.",
    //   link: "",
    //   linkLabel: "",
    //   series: "Domoween",
    //   art: "wc_43_witch-broom",
    //   image: ""
    // },
  ]
};
