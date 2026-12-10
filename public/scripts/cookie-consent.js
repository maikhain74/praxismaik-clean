(() => {
  "use strict";

  const MEASUREMENT_ID = "G-56E225FCSC";
  const CONSENT_KEY = "praxismaik_cookie_consent";
  const CONSENT_VERSION = 1;
  const CONSENT_DURATION =
    180 * 24 * 60 * 60 * 1000;

  const DISABLE_KEY =
    "ga-disable-" + MEASUREMENT_ID;

  const sensitivePaths = [
    "/premium-aktivieren",
    "/passwort-neu",
    "/login",
    "/register",
    "/passwort-vergessen",
    "/vertrag-widerrufen",
    "/premium-kauf-erfolg",
  ];

  const pathname =
    window.location.pathname.replace(/\/+$/, "") || "/";

  const productionHost =
    window.location.protocol === "https:" &&
    window.location.hostname === "www.praxismaik.de";

  const analyticsAllowed =
    productionHost &&
    !sensitivePaths.includes(pathname) &&
    !pathname.endsWith("/erfolg") &&
    pathname !== "/erfolg" &&
    !window.location.search &&
    !window.location.hash;

  let analyticsStarted = false;
  let analyticsLoaded = false;
  let consentBlocked = false;
  let expiryTimer = null;

  window[DISABLE_KEY] = true;

  function readConsent() {
    try {
      const raw = localStorage.getItem(CONSENT_KEY);

      if (!raw) return null;

      const consent = JSON.parse(raw);

      if (
        consent.version !== CONSENT_VERSION ||
        !["accepted", "rejected"].includes(consent.choice) ||
        !Number.isFinite(consent.savedAt) ||
        !Number.isFinite(consent.expiresAt) ||
        consent.savedAt > Date.now() ||
        consent.expiresAt <= consent.savedAt ||
        consent.expiresAt - consent.savedAt > CONSENT_DURATION ||
        consent.expiresAt <= Date.now()
      ) {
        return null;
      }

      return consent.choice;

    } catch {
      return null;
    }
  }

  function saveConsent(choice) {
    try {
      localStorage.setItem(
        CONSENT_KEY,
        JSON.stringify({
          version: CONSENT_VERSION,
          choice,
          savedAt: Date.now(),
          expiresAt: Date.now() + CONSENT_DURATION,
        })
      );

      return true;

    } catch {
      return false;
    }
  }

  function hasStoredConsent() {
    return (
      !consentBlocked &&
      readConsent() === "accepted"
    );
  }

  function hasConsent() {
    return (
      analyticsAllowed &&
      hasStoredConsent()
    );
  }

  window.hasPraxisMaikAnalyticsConsent =
    hasConsent;

  function checkConsentExpiry() {
    if (expiryTimer !== null) {
      window.clearTimeout(expiryTimer);
      expiryTimer = null;
    }

    if (!hasConsent()) {
      if (analyticsStarted) {
        stopAnalytics();

        if (!consentBlocked) {
          window.location.reload();
        }
      }
      return;
    }

    try {
      const consent = JSON.parse(
        localStorage.getItem(CONSENT_KEY)
      );

      const remaining =
        consent.expiresAt - Date.now();

      expiryTimer = window.setTimeout(
        checkConsentExpiry,
        Math.min(
          Math.max(remaining, 0),
          60000
        )
      );

    } catch {
      consentBlocked = true;
      stopAnalytics();
    }
  }

  function cleanPageLocation() {
    return (
      window.location.origin +
      window.location.pathname
    );
  }

  function cleanReferrer() {
    try {
      if (!document.referrer) return "";

      const url = new URL(document.referrer);

      if (url.origin === window.location.origin) {
        return url.origin + url.pathname;
      }

      return url.origin;

    } catch {
      return "";
    }
  }

  function startAnalytics() {
    if (
      analyticsStarted ||
      !hasConsent()
    ) {
      return;
    }

    analyticsStarted = true;
    window[DISABLE_KEY] = false;
    checkConsentExpiry();

    window.dataLayer =
      window.dataLayer || [];

    window.gtag = function () {
      if (!hasConsent()) return;

      window.dataLayer.push(arguments);
    };

    window.gtag("consent", "default", {
      analytics_storage: "granted",
      ad_storage: "denied",
      ad_user_data: "denied",
      ad_personalization: "denied",
    });

    window.gtag("js", new Date());

    window.gtag("config", MEASUREMENT_ID, {
      send_page_view: false,
      allow_google_signals: false,
      allow_ad_personalization_signals: false,
      page_location: cleanPageLocation(),
      page_referrer: cleanReferrer(),
    });

    const script = document.createElement("script");

    script.async = true;

    script.src =
      "https://www.googletagmanager.com/gtag/js?id=" +
      MEASUREMENT_ID;

    script.referrerPolicy = "no-referrer";

    script.onload = function () {
      if (!hasConsent()) {
        stopAnalytics();
        return;
      }

      analyticsLoaded = true;
      processPendingPurchases();
    };

    script.onerror = function () {
      analyticsLoaded = false;
      analyticsStarted = false;
      window[DISABLE_KEY] = true;
      window.dataLayer = [];
      script.remove();
    };

    document.head.appendChild(script);

    window.gtag("event", "page_view", {
      page_location: cleanPageLocation(),
      page_referrer: cleanReferrer(),
    });
  }

  function clearAnalyticsStorage() {
    try {
      const cookies = document.cookie.split(";");

      const domains = [
        "",
        window.location.hostname,
      ];

      if (
        window.location.hostname === "praxismaik.de" ||
        window.location.hostname.endsWith(".praxismaik.de")
      ) {
        domains.push("praxismaik.de");
        domains.push(".praxismaik.de");
      }

      const paths = new Set(["/"]);

      let currentPath = "";

      for (const part of pathname.split("/").filter(Boolean)) {
        currentPath += "/" + part;
        paths.add(currentPath);
        paths.add(currentPath + "/");
      }

      for (const cookie of cookies) {
        const name = cookie.split("=")[0].trim();

        if (
          name !== "_ga" &&
          !name.startsWith("_ga_") &&
          name !== "_gid" &&
          !name.startsWith("_gat")
        ) {
          continue;
        }

        for (const domain of domains) {
          for (const path of paths) {
            document.cookie =
              name +
              "=; Max-Age=0; Path=" +
              path +
              (domain ? "; Domain=" + domain : "");
          }
        }
      }

      for (
        let index = localStorage.length - 1;
        index >= 0;
        index--
      ) {
        const key = localStorage.key(index);

        if (
          key &&
          key.startsWith("praxismaik_ga4_purchase_")
        ) {
          localStorage.removeItem(key);
        }
      }

    } catch {
      // Analytics-Speicherfehler duerfen
      // keine Websitefunktion beeintraechtigen.
    }
  }

  function stopAnalytics() {
    window[DISABLE_KEY] = true;
    analyticsLoaded = false;

    if (expiryTimer !== null) {
      window.clearTimeout(expiryTimer);
      expiryTimer = null;
    }

    if (!hasStoredConsent()) {
      clearAnalyticsStorage();
      clearPendingPurchases();
    }
  }

  window.trackPraxisMaikEvent = function (
    eventName,
    eventParams = {}
  ) {
    try {
      if (
        !hasConsent() ||
        !analyticsStarted ||
        typeof window.gtag !== "function"
      ) {
        return false;
      }

      window.gtag("event", eventName, {
        ...eventParams,
        page_path: pathname,
        page_location: cleanPageLocation(),
        page_referrer: cleanReferrer(),
      });

      return true;

    } catch {
      return false;
    }
  };

  const PURCHASE_QUEUE_KEY =
    "praxismaik_pending_purchases";

  const PURCHASE_QUEUE_DURATION =
    30 * 60 * 1000;

  const allowedProducts = Object.freeze({
    "praxismaik-premium-azubi":
      "PraxisMaik Premium",
    "praxismaik-premium-praxisanleiter":
      "PraxisMaik Praxisanleiter Premium",
    "medikamentenlehre-masterkit":
      "Medikamentenlehre-Masterkit",
    "fachgespraech-masterkit":
      "Fachgespräch-Masterkit Generalistik",
  });

  function clearPendingPurchases() {
    try {
      sessionStorage.removeItem(PURCHASE_QUEUE_KEY);
    } catch {
      // Websitefunktion bleibt unbeeintraechtigt.
    }
  }

  function readPendingPurchases() {
    try {
      if (!hasStoredConsent()) {
        clearPendingPurchases();
        return [];
      }

      const raw = sessionStorage.getItem(
        PURCHASE_QUEUE_KEY
      );

      if (!raw) return [];

      const queue = JSON.parse(raw);

      if (!Array.isArray(queue)) {
        clearPendingPurchases();
        return [];
      }

      return queue.filter(item =>
        item &&
        typeof item.transactionId === "string" &&
        /^[a-f0-9]{64}$/.test(item.transactionId) &&
        Number.isFinite(item.value) &&
        item.value > 0 &&
        item.currency === "EUR" &&
        Object.prototype.hasOwnProperty.call(
          allowedProducts,
          item.itemId
        ) &&
        Number.isFinite(item.createdAt) &&
        item.createdAt <= Date.now() &&
        Date.now() - item.createdAt <
          PURCHASE_QUEUE_DURATION
      ).slice(0, 20);

    } catch {
      return [];
    }
  }

  window.trackPraxisMaikPurchase = async function (
    sessionId,
    purchaseParams = {}
  ) {
    try {
      const purchasePage =
        pathname === "/erfolg" ||
        pathname === "/premium-kauf-erfolg" ||
        pathname ===
          "/shop/medikamentenlehre-masterkit/erfolg" ||
        pathname ===
          "/shop/fachgespraech-masterkit/erfolg";

      if (
        !productionHost ||
        !purchasePage ||
        !hasStoredConsent() ||
        typeof sessionId !== "string" ||
        !sessionId.startsWith("cs_live_") ||
        !window.crypto?.subtle
      ) {
        return false;
      }

      const value = Number(purchaseParams.value);
      const itemId =
        purchaseParams.items?.[0]?.item_id;

      if (
        !Number.isFinite(value) ||
        value <= 0 ||
        purchaseParams.currency !== "EUR" ||
        !Array.isArray(purchaseParams.items) ||
        purchaseParams.items.length !== 1 ||
        typeof itemId !== "string" ||
        !Object.prototype.hasOwnProperty.call(
          allowedProducts,
          itemId
        )
      ) {
        return false;
      }

      const input = new TextEncoder().encode(
        "praxismaik-ga4-purchase-v1:" + sessionId
      );

      const digest = await window.crypto.subtle.digest(
        "SHA-256",
        input
      );

      const transactionId = Array.from(
        new Uint8Array(digest)
      ).map(
        byte => byte.toString(16).padStart(2, "0")
      ).join("");

      if (!hasStoredConsent()) {
        return false;
      }

      const trackingKey =
        "praxismaik_ga4_purchase_" + transactionId;

      const legacyTrackingKey =
        "praxismaik_ga4_purchase_" + sessionId;

      if (
        localStorage.getItem(trackingKey) ||
        localStorage.getItem(legacyTrackingKey)
      ) {
        return false;
      }

      const queue = readPendingPurchases();

      if (
        queue.some(
          item => item.transactionId === transactionId
        )
      ) {
        return false;
      }

      queue.push({
        transactionId,
        value,
        currency: "EUR",
        itemId,
        createdAt: Date.now(),
      });

      sessionStorage.setItem(
        PURCHASE_QUEUE_KEY,
        JSON.stringify(queue.slice(-20))
      );

      return true;

    } catch {
      return false;
    }
  };

  function processPendingPurchases() {
    if (
      !productionHost ||
      !hasConsent() ||
      !analyticsStarted ||
      !analyticsLoaded
    ) {
      return;
    }

    try {
      const queue = readPendingPurchases();
      const remaining = [];

      for (const item of queue) {
        if (!hasConsent()) {
          clearPendingPurchases();
          return;
        }

        const trackingKey =
          "praxismaik_ga4_purchase_" +
          item.transactionId;

        if (localStorage.getItem(trackingKey)) {
          continue;
        }

        const tracked = window.trackPraxisMaikEvent(
          "purchase",
          {
            transaction_id: item.transactionId,
            value: item.value,
            currency: "EUR",
            items: [
              {
                item_id: item.itemId,
                item_name: allowedProducts[item.itemId],
                price: item.value,
                quantity: 1,
              }
            ],
          }
        );

        if (tracked && hasConsent()) {
          localStorage.setItem(trackingKey, "1");
        } else {
          remaining.push(item);
        }
      }

      if (!hasStoredConsent()) {
        clearPendingPurchases();
        return;
      }

      if (remaining.length === 0) {
        clearPendingPurchases();
      } else {
        sessionStorage.setItem(
          PURCHASE_QUEUE_KEY,
          JSON.stringify(remaining)
        );
      }

    } catch {
      // Trackingfehler beeintraechtigen keine Websitefunktion.
    }
  }

  function showSettings() {
    const banner = document.getElementById(
      "praxismaik-cookie-consent"
    );

    if (banner) {
      banner.hidden = false;
    }
  }

  function hideSettings() {
    const banner = document.getElementById(
      "praxismaik-cookie-consent"
    );

    if (banner) {
      banner.hidden = true;
    }
  }

  window.openPraxisMaikCookieSettings =
    showSettings;

  function chooseConsent(choice) {
    const wasStarted = analyticsStarted;

    const saved = saveConsent(choice);

    if (!saved) {
      consentBlocked = true;
      stopAnalytics();

      try {
        localStorage.removeItem(CONSENT_KEY);
      } catch {
        // Browserspeicher nicht verfuegbar.
      }

      hideSettings();

      window.alert(
        "Deine Einstellung konnte nicht dauerhaft gespeichert werden. " +
        "Analytics bleibt auf dieser Seite deaktiviert. " +
        "Bitte pruefe gegebenenfalls deine Browsereinstellungen."
      );

      return;
    }

    consentBlocked = false;
    hideSettings();

    if (choice === "accepted") {
      startAnalytics();

    } else {
      stopAnalytics();

      if (wasStarted) {
        window.location.reload();
      }
    }
  }

  function initializeInterface() {
    const accept = document.getElementById(
      "cookie-consent-accept"
    );

    const reject = document.getElementById(
      "cookie-consent-reject"
    );

    if (accept) {
      accept.addEventListener("click", () => {
        chooseConsent("accepted");
      });
    }

    if (reject) {
      reject.addEventListener("click", () => {
        chooseConsent("rejected");
      });
    }

    document.addEventListener("click", (event) => {
      if (!(event.target instanceof Element)) {
        return;
      }

      const settings = event.target.closest(
        "[data-cookie-settings]"
      );

      if (settings) {
        event.preventDefault();
        showSettings();
        return;
      }

      if (!hasConsent()) return;

      const trackedElement = event.target.closest(
        "[data-ga-event]"
      );

      if (!trackedElement) return;

      const eventName =
        trackedElement.getAttribute("data-ga-event");

      if (!eventName) return;

      let linkUrl = "";

      try {
        const href =
          trackedElement.getAttribute("href");

        if (href) {
          const url = new URL(
            href,
            window.location.origin
          );

          if (url.origin === window.location.origin) {
            linkUrl = url.pathname;
          }
        }
      } catch {
        linkUrl = "";
      }

      window.trackPraxisMaikEvent(eventName, {
        link_url: linkUrl,
      });
    });

    if (
      !readConsent() &&
      !sensitivePaths.includes(pathname)
    ) {
      showSettings();
    }
  }

  window.addEventListener("pageshow", () => {
    checkConsentExpiry();
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      checkConsentExpiry();
    }
  });

  window.addEventListener("storage", (event) => {
    if (
      event.key !== CONSENT_KEY &&
      event.key !== null
    ) {
      return;
    }

    if (!hasConsent()) {
      stopAnalytics();

      if (analyticsStarted) {
        window.location.reload();
      }

    } else {
      hideSettings();
      startAnalytics();
    }
  });

  if (hasConsent()) {
    startAnalytics();
  } else {
    stopAnalytics();
  }

  if (document.readyState === "loading") {
    document.addEventListener(
      "DOMContentLoaded",
      initializeInterface,
      { once: true }
    );
  } else {
    initializeInterface();
  }

})();
