package com.squarrel.nuttype;

/**
 * The one reading of where phone requests go, used by Relay.request (after the sconnect worker answers not ready) and by
 * the Transcribe with row and chip. Order: sconnect pinned, then the cloud relay when selected, then the plain private URL.
 */
final class Routes {
  enum Route { SCONNECT, CLOUD, PLAIN, NONE }

  static Route pick(boolean sconnectPinned, boolean cloudSelected, boolean plainPaired) {
    return sconnectPinned ? Route.SCONNECT : cloudSelected ? Route.CLOUD : plainPaired ? Route.PLAIN : Route.NONE;
  }

  /** Words for the row and chip. host: the pinned computer's name; cloudFallback: the plain URL is a paired Tailscale URL. */
  static String text(Route r, String host, boolean cloudFallback) {
    switch (r) {
      case SCONNECT: return (host == null || host.isEmpty() ? "Your computer" : host) + " (sconnect)";
      case CLOUD: return cloudFallback ? "Cloud relay · private URL as fallback" : "Cloud relay";
      case PLAIN: return "Private URL";
      default: return "Not connected";
    }
  }

  private Routes() {}
}
