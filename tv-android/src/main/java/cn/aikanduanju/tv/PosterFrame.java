package cn.aikanduanju.tv;

// Coordinates are relative to the output rectangle. The foreground always scales uniformly.
final class PosterFrame {
    final float left,top,right,bottom,scale,dx,dy;
    final boolean soften;

    PosterFrame(int width,int height,int imageWidth,int imageHeight,boolean hero) {
        this(width,height,imageWidth,imageHeight,hero,Float.NaN,Float.NaN);
    }
    // A normalized focal point can be supplied with curated artwork, without title-specific rules.
    PosterFrame(int width,int height,int imageWidth,int imageHeight,boolean hero,float focusX,float focusY) {
        float aspect=(float)imageWidth/imageHeight,slot=(float)width/height;
        boolean portrait=aspect<=1f;
        // The sharp layer keeps at least 69% of a vertical poster, irrespective of the slot
        // width. Only the soft surround grows on extra-wide rows.
        float w=Math.min(width,height*aspect*(portrait?1.44f:1.65f));
        float h=height;
        // Small thumbnails keep a modest sharp area. The same photo extends to the edges.
        float limit=2.6f*Math.max(1,width/1536f);
        w=Math.min(w,imageWidth*limit);
        h=Math.min(h,imageHeight*limit);
        // Wide heroes place text on the left. Compact rank previews put it below the subject.
        float anchor=hero&&slot>=1.5f?.73f:.5f;
        left=Math.min(width-w,width*anchor-w/2);
        top=(height-h)/2;right=left+w;bottom=top+h;
        soften=left>.5f||top>.5f||right<width-.5f;
        scale=Math.max(w/imageWidth,h/imageHeight);
        float excessX=Math.max(0,imageWidth*scale-w),excessY=Math.max(0,imageHeight*scale-h);
        float offsetX=Float.isNaN(focusX)?excessX*(hero?.57f:.5f):clamp(focusX*imageWidth*scale-w*.5f,excessX);
        float offsetY=Float.isNaN(focusY)?excessY*(portrait?(hero?.16f:.28f):.42f):
            clamp(focusY*imageHeight*scale-h*.45f,excessY);
        dx=left-offsetX;dy=top-offsetY;
    }
    private static float clamp(float value,float max){return Math.min(max,Math.max(0,value));}

    // Only a backdrop can crop the art. Cards keep even unusually tall or wide
    // covers in full; the soft layer behind them fills the unused edges.
    static float cardScale(int width,int height,int imageWidth,int imageHeight){
        return Math.min((float)width/imageWidth,(float)height/imageHeight);
    }

    // Separable blur on a thumbnail (at most 53 x 53). Transpose after each
    // pass so the same kernel treats both axes and cannot wrap into the next row.
    static void soften(int[] pixels,int width,int height){
        int[] scratch=new int[pixels.length];
        for(int pass=0;pass<2;pass++){
            blurRows(pixels,scratch,width,height);
            blurRows(scratch,pixels,height,width);
        }
    }
    private static void blurRows(int[] in,int[] out,int width,int height){
        for(int y=0;y<height;y++)for(int x=0;x<width;x++){
            int r=0,g=0,b=0;
            for(int k=-3;k<=3;k++){
                int rgb=in[y*width+Math.max(0,Math.min(width-1,x+k))];
                r+=rgb>>16&255;g+=rgb>>8&255;b+=rgb&255;
            }
            out[x*height+y]=0xff000000|((r+3)/7<<16)|((g+3)/7<<8)|(b+3)/7;
        }
    }

    static int tier(int width){
        if(width<=160)return 160;
        if(width<=320)return 320;
        if(width<=640)return 640;
        if(width<=960)return 960;
        return width<=1400?1400:1920;
    }
    static int sample(int width,int height,int target){
        int sample=1;
        // Tiers round up. A 1080 px poster on a 550 px card should decode to 540 px, not 1080.
        while(width/(2*sample)>=target*.8f||(long)(width/sample)*(height/sample)>2_600_000L)sample*=2;
        return sample;
    }
}
