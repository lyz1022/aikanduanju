package cn.aikanduanju.tv;

import org.junit.Test;
import static org.junit.Assert.*;
import static cn.aikanduanju.tv.VisualSpec.*;

public class VisualSpecTest {
    private static double channel(int v){
        double c=(v&255)/255.;
        return c<=.04045?c/12.92:Math.pow((c+.055)/1.055,2.4);
    }
    private static double light(int color){
        return .2126*channel(color>>16)+.7152*channel(color>>8)+.0722*channel(color);
    }
    private static void contrast(int a,int b,double minimum){
        double x=light(a),y=light(b);
        assertTrue((Math.max(x,y)+.05)/(Math.min(x,y)+.05)>=minimum);
    }
    private static int over(int color,int base){
        int a=color>>>24,result=0;
        for(int shift=0;shift<=16;shift+=8)
            result|=(((color>>shift&255)*a+(base>>shift&255)*(255-a)+127)/255)<<shift;
        return result;
    }
    @Test public void controlsRemainReadableOverLightAndDarkArt(){
        for(int base:new int[]{0xffffffff,0xff000000}){
            int nav=over(topShade()[1],base),title=over(titleShade()[3],base);
            contrast(MUTED,nav,4.5);
            contrast(INK,nav,4.5);
            contrast(ACCENT,nav,3);
            contrast(INK,title,4.5);
            contrast(PINNED,title,4.5);
        }
        for(int surface:new int[]{PANEL,DIALOG,BG,SELECTED}){
            contrast(MUTED,surface,4.5);
            contrast(ACCENT,surface,4.5);
            contrast(PINNED,surface,4.5);
            contrast(INK,surface,4.5);
        }
        contrast(INK,CTA,4.5);
        contrast(BG,INK,4.5);
    }

    @Test public void portraitCardsRetainAllFourEdgesAtEveryResolution(){
        for(float scale:new float[]{1280f/960,2,4})
            for(int[] cell:new int[][]{{RAIL_WIDTH,RAIL_HEIGHT},{104,RECENT_HEIGHT},{102,145},
                   {106,149},{89,121},{129,175},{34,44},{39,54},{36,40}})
                for(int[] source:new int[][]{{1080,1920},{700,1000},{900,1200},{1024,1024},{1920,1080}}){
                    int w=Math.round(cell[0]*scale),h=Math.round(cell[1]*scale);
                    float fit=PosterFrame.cardScale(w,h,source[0],source[1]);
                    assertTrue(source[0]*fit<=w+.001f&&source[1]*fit<=h+.001f);
                    assertTrue(Math.abs(source[0]*fit-w)<.001f||Math.abs(source[1]*fit-h)<.001f);
                }
    }
    @Test public void headerAndLastColumnAndSecondDatedRowSurviveOverscan(){
        for(float scale:new float[]{1280f/960,2,4}){
            assertTrue(Math.round(HEADER_TOP*scale)>=540*scale*.05f);
            assertTrue(Math.round(RAIL_X*scale)>=960*scale*.05f);
            int last=RAIL_X+(RAIL_COUNT-1)*(RAIL_WIDTH+RAIL_GAP);
            assertTrue(Math.round(last*scale)+Math.round(RAIL_WIDTH*scale)<=960*scale*.95f);
            int bottom=Math.round(75*scale)+Math.round((RECENT_TOP+RECENT_STEP+RECENT_HEIGHT+26)*scale)
                +Math.round(19*scale);
            assertTrue(bottom<=540*scale*.95f);
        }
    }
}
