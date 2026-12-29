package cn.aikanduanju.tv;

// Positions use the same 960 × 540 logical space as the rest of the TV UI.
final class ProfileArc {
    static final int VISIBLE=7;
    static final int BUFFERED=VISIBLE+2;
    static final int MIDDLE=480, CENTER_Y=246, FACE=140;

    private ProfileArc(){}
    static int wrap(int value,int count){
        int index=value%count;
        return index<0?index+count:index;
    }
    static int slots(int count){return Math.min(BUFFERED,count);}
    static int first(float position,int count){
        return Math.round(position)-(slots(count)-1)/2;
    }
    static float x(float distance){
        float d=Math.min(4f,Math.abs(distance));
        return MIDDLE+Math.signum(distance)*d*(154.5f-8.8f*d);
    }
    static float y(float distance){
        float d=Math.abs(distance);
        return CENTER_Y-d*(2f+1.75f*d);
    }
    static float scale(float distance){
        float d=Math.abs(distance);
        return 1f/(1f+.16f*d);
    }
    // Three visible depth levels, with intermediate shades for moving portraits.
    static final int SHADES=36;
    static int shade(float distance){
        return Math.min(SHADES,Math.round(Math.abs(distance)*(SHADES/3f)));
    }
    static float opacity(float distance,int count){
        int limit=Math.min(VISIBLE,count);
        int edge=distance<0?(limit-1)/2:limit/2;
        float d=Math.abs(distance);
        // Fade a recycled view before it changes sides. Even counts have one extra on the right.
        float fade=Math.max(0,Math.min(1f,(edge+.5f-d)*2f));
        return fade*Math.max(.28f,1f-.07f*d);
    }
}
