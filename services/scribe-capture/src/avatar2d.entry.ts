/** 2D avatar entry — a browser IIFE (scripts/build-capture.mjs) injected as an
 *  init script when RELAY_SCRIBE_AVATAR=1 and 3D is off. */
import { installAvatar2d } from "./avatar2d.js";

installAvatar2d();
