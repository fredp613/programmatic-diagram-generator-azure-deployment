# JointJS (vendored)

`joint.min.js` is **JointJS v4.3.5**, taken unmodified from the npm package
`@joint/core@4.3.5` (`dist/joint.min.js`).

It is vendored rather than loaded from a CDN for the same reason everything else
here is: the app used to lose its diagram renderer whenever a CDN was
unreachable, and the standalone HTML report has to open from a local disk with
no network at all.

**Licence: MPL-2.0** — see `LICENSE`, and the notice preserved at the top of
`joint.min.js`. The MPL covers this file; it is used as-is and is not modified,
so the obligation is satisfied by shipping the licence alongside it. If you ever
need to patch it, the patched file has to stay under the MPL and the change has
to be published — prefer wrapping it from `public/js/diagram-view-joint.js`.

Version 4 is deliberate: v3 pulls in jQuery, Backbone and Lodash as runtime
dependencies. v4 has none — verified, the bundle contains no reference to
jQuery, Backbone or `require(`.
