package cn.aikanduanju.tv;

/** Shared TV design values in the 960 x 540 reference frame. Artwork may bleed. */
final class VisualSpec {
    private VisualSpec(){}
    static final int INK=0xfff8f8f9, MUTED=0xffc4c9d4, DIM=0xffa4aab8, BG=0xff101217;
    static final int ACCENT=0xffff8669, CTA=0xffbf3025, PANEL=0xff242831, PINNED=0xffff6767;
    static final int DIALOG=0xff191d27, SCRIM=0xc4070910, SELECTED=0xff392523;
    static final int CARD_RADIUS=7, DIALOG_RADIUS=12;
    static final int SETTLE_MS=200, FADE_MS=160;
    static final int HEADER_TOP=28, HEADER_HEIGHT=36;
    static final int RAIL_X=52, RAIL_GAP=14, RAIL_COUNT=7, RAIL_HEIGHT=143;
    static final int RAIL_WIDTH=(960-2*RAIL_X-(RAIL_COUNT-1)*RAIL_GAP)/RAIL_COUNT;
    static final int RECENT_TOP=48, RECENT_STEP=199, RECENT_HEIGHT=145;

    // Keep navigation and controls legible even over pure white key art.
    static final int NAV_SHADE=0xd4101217, COPY_SHADE=0xe3101217;
    static int[] topShade(){return new int[]{0xf0101217,NAV_SHADE,0x00101217};}
    static int[] titleShade(){return new int[]{BG,0xfa101217,0xf4101217,COPY_SHADE,0x94101217,0x00101217};}
}
