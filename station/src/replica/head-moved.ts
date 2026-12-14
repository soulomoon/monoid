/// A head patch a place refused for its data, or a head it holds after a put that is not the one put: the place is not
/// where this station thought (another run handed over to it, or it kept a head ahead). The levelling stops before it
/// moves on or drops anything, and the next starts from what the place holds (places.ts `level`).
export class HeadMoved extends Error {}
