package cn.aikanduanju.tv;

import org.junit.Test;
import static cn.aikanduanju.tv.PlayerMedia.*;
import static org.junit.Assert.*;

public class PlayerMediaTest {
    @Test public void dimensionsRetainTheirActualOrderAndPixels(){
        assertEquals("1080 × 1920",size(1080,1920));
        assertEquals("1024 × 576",size(1024,576));
        assertEquals(UNKNOWN,size(-1,1080));
        assertEquals(UNKNOWN,size(1920,0));
    }
    @Test public void rateIsTheVideoTrackAverageOnly(){
        assertEquals("900.828 kbps",videoRate(900828,false));
        assertEquals("1.408 Mbps",videoRate(1408174,false));
        assertEquals("1 Mbps",videoRate(1000000,false));
        assertEquals(UNKNOWN,videoRate(-1,false));
        assertEquals(UNKNOWN,videoRate(0,false));
        assertEquals(UNKNOWN,videoRate(900828,true));
    }
    @Test public void fractionalRatesAreNotConvertedToWholeNumbers(){
        assertEquals("29.97 fps",frameRate(30000f/1001));
        assertEquals("23.976 fps",frameRate(24000f/1001));
        assertEquals("25 fps",frameRate(25));
        for(float f:new float[]{0,-1,Float.NaN,Float.POSITIVE_INFINITY})assertEquals(UNKNOWN,frameRate(f));
    }
    @Test public void codecLabelsDependOnTheActiveVideoMimeType(){
        assertEquals("H.264",codecName("video/avc"));
        assertEquals("H.265",codecName("video/hevc"));
        assertEquals("H.266",codecName("video/vvc"));
        assertEquals(UNKNOWN,codecName(null));
        assertEquals(UNKNOWN,codecName("application/x-mpegURL"));
    }
}
