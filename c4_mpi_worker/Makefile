CXX      = mpic++
CXXFLAGS = -O2 -fopenmp -Wall -Wextra
LDFLAGS  = -lssl -lcrypto -fopenmp
TARGET   = bmp_crypto
SRC      = bmp_crypto.cpp

.PHONY: all clean

all: $(TARGET)

$(TARGET): $(SRC)
	$(CXX) $(CXXFLAGS) -o $@ $< $(LDFLAGS)

clean:
	rm -f $(TARGET)
