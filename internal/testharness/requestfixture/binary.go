package requestfixture

import (
	"net"
	"testing"
	"time"

	"core/shared/protoapi"
	connectionpb "core/shared/protoapi/gen/kent/api/connection"
	sharedpb "core/shared/protoapi/gen/kent/api/shared"
	"core/shared/protocol"

	"golang.org/x/net/websocket"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

func DialBinary(t *testing.T, network, address string, protocols ...string) *websocket.Conn {
	t.Helper()
	dialer := net.Dialer{Timeout: 5 * time.Second}
	raw, err := dialer.DialContext(t.Context(), network, address)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = raw.Close() })
	if err := raw.SetDeadline(time.Now().Add(10 * time.Second)); err != nil {
		t.Fatal(err)
	}
	config, err := websocket.NewConfig("ws://localhost/rpc", "http://localhost")
	if err != nil {
		t.Fatal(err)
	}
	config.Protocol = protocols
	conn, err := websocket.NewClient(config, raw)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	if len(protocols) == 1 && (len(config.Protocol) != 1 || config.Protocol[0] != protocols[0]) {
		t.Fatalf("negotiated protocols = %v", config.Protocol)
	}
	return conn
}

func Handshake(t *testing.T, conn *websocket.Conn) {
	t.Helper()
	result := HandshakeVersion(t, conn, protocol.Version)
	if result.GetSuccess() == nil {
		t.Fatalf("handshake refused: %v", result.GetError())
	}
}

func HandshakeVersion(t *testing.T, conn *websocket.Conn, version string) *connectionpb.HandshakeResult {
	t.Helper()
	method := connectionpb.File_kent_api_connection_connection_proto.Services().
		ByName("ConnectionService").Methods().ByName("Handshake")
	result := &connectionpb.HandshakeResult{}
	CallDescriptor(t, conn, "handshake", method, &connectionpb.HandshakeRequest{ProtocolVersion: version}, result)
	return result
}

func CallDescriptor(
	t *testing.T,
	conn *websocket.Conn,
	correlation string,
	method protoreflect.MethodDescriptor,
	request proto.Message,
	result proto.Message,
) {
	t.Helper()
	operation := SendDescriptor(t, conn, correlation, method, request)
	response := ReceiveDescriptorResult(t, conn)
	if response.Operation != operation.Name || response.GetCorrelation() != correlation {
		t.Fatalf("%s result has mismatched operation or correlation", operation.Name)
	}
	if err := protoapi.Unmarshal(response.Payload, result); err != nil {
		t.Fatalf("unmarshal %s result: %v", operation.Name, err)
	}
	if err := protoapi.Validate(result); err != nil {
		t.Fatalf("validate %s result: %v", operation.Name, err)
	}
}

func ReceiveDescriptorResult(t *testing.T, conn *websocket.Conn) *sharedpb.Result {
	t.Helper()
	var responseFrame []byte
	if err := websocket.Message.Receive(conn, &responseFrame); err != nil {
		t.Fatalf("receive generated result: %v", err)
	}
	envelope, err := protoapi.DecodeEnvelope(responseFrame)
	if err != nil {
		t.Fatalf("decode result envelope: %v", err)
	}
	if failure := envelope.GetTransportFailure(); failure != nil {
		t.Fatalf("transport failure: %+v", failure)
	}
	response := envelope.GetResult()
	if response == nil {
		t.Fatal("generated result is required")
	}
	return response
}

func SendDescriptor(t *testing.T, conn *websocket.Conn, correlation string, method protoreflect.MethodDescriptor, request proto.Message) protoapi.Operation {
	t.Helper()
	operation, err := protoapi.OperationFromDescriptor(method)
	if err != nil {
		t.Fatalf("operation descriptor: %v", err)
	}
	if err := protoapi.Validate(request); err != nil {
		t.Fatalf("validate %s request: %v", operation.Name, err)
	}
	payload, err := protoapi.Marshal(request)
	if err != nil {
		t.Fatalf("marshal %s request: %v", operation.Name, err)
	}
	encoded, err := protoapi.EncodeEnvelope(&sharedpb.Envelope{
		Frame: &sharedpb.Envelope_Call{Call: &sharedpb.Call{
			Operation:   operation.Name,
			Correlation: &correlation,
			Payload:     payload,
		}},
	})
	if err != nil {
		t.Fatalf("encode %s call: %v", operation.Name, err)
	}
	if err := websocket.Message.Send(conn, encoded); err != nil {
		t.Fatalf("send %s: %v", operation.Name, err)
	}
	return operation
}
